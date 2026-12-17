import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const API = "https://api.cloudflare.com/client/v4";

/**
 * POST /zones/{zone_id}/email/sending/subdomains returns SubdomainCreateResponse
 * (enabled, name, tag, dkim_selector, return_path_domain, …) and no DNS records.
 * https://developers.cloudflare.com/api/resources/email_sending/subresources/subdomains/methods/create/
 * Expected records are a separate GET …/subdomains/{id}/dns. Some responses may
 * still include result.records; those are published only when the zone lacks them.
 */
export class InstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstallError";
  }
}

export interface DnsRecord {
  id?: string;
  type: string;
  name: string;
  content: string;
  ttl?: number;
  priority?: number;
}

export interface CatchAllRule {
  id?: string;
  enabled: boolean;
  matchers: { type: string }[];
  actions: { type: string; value?: string[] | string }[];
}

export type DnsAction =
  | { kind: "create-dns"; record: DnsRecord }
  | { kind: "skip-dns"; record: DnsRecord; reason: string }
  | { kind: "keep-existing-auth"; record: DnsRecord; existing: DnsRecord; reason: string }
  | { kind: "patch-dns"; record: DnsRecord; existing: DnsRecord; reason: string }
  | { kind: "conflict-dns"; record: DnsRecord; reason: string };

export interface CredentialSource {
  home: string;
  env: NodeJS.ProcessEnv;
  legacyDirExists: boolean;
}

export interface InstallEmailDnsOptions {
  mailDomain: string;
  workerName?: string;
  wranglerConfigText?: string;
  wranglerConfigPath?: string;
  dryRun?: boolean;
  replaceExistingAuth?: boolean;
  setCatchAll?: boolean;
  credential?: string;
  credentialSource?: CredentialSource;
  fetchImpl?: typeof fetch;
  onPlan?: (text: string) => void;
}

export interface InstallResult {
  ok: boolean;
  text: string;
  credentialSource: "api-token" | "wrangler-login";
}

const PERMISSIONS = [
  "Account / Workers Scripts: Read (Workers Scripts Read) — confirm the Worker exists before routing mail to it",
  "Account / Email Sending: Edit (Email Sending Write) — create the sending subdomain; reading its DNS also accepts Email Sending Read",
  "Zone / Zone: Read (Zone Read) — resolve the zone",
  "Zone / Zone Settings: Edit (Zone Settings Write) — enable Email Routing, which adds and locks MX and SPF",
  "Zone / Email Routing Rules: Edit (Email Routing Rules Write) — point the catch-all at the Worker",
  "Zone / DNS: Read (DNS Read) — list records so a re-run skips ones that already match",
  "Zone / DNS: Edit (DNS Write) — create sending records that are still missing",
].join("\n");

export function wranglerOauthConfigPath(home: string, xdgConfigHome: string | undefined, legacyDirExists: boolean): string {
  if (legacyDirExists) return join(home, ".wrangler", "config", "default.toml");
  const xdg = xdgConfigHome && xdgConfigHome.length > 0 ? xdgConfigHome : join(home, ".config");
  return join(xdg, ".wrangler", "config", "default.toml");
}

export function oauthTokenFromToml(text: string): string | null {
  const match = text.match(/^\s*oauth_token\s*=\s*"([^"\\\n]+)"\s*$/m) ?? text.match(/^\s*oauth_token\s*=\s*'([^'\\\n]+)'\s*$/m);
  const token = match?.[1]?.trim();
  return token ? token : null;
}

export function normalizeTxtContent(content: string): string {
  const trimmed = content.trim();
  if (!trimmed.includes('"')) return trimmed;
  return joinTxtCharacterStrings(trimmed);
}

export function workerNameFromWranglerConfig(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const parsed = JSON.parse(trimmed) as { name?: unknown };
  if (typeof parsed.name !== "string") return null;
  const name = parsed.name.trim();
  return name.length > 0 ? name : null;
}

export function recordsFromSubdomainCreate(body: unknown): DnsRecord[] | null {
  if (!body || typeof body !== "object") return null;
  const result = (body as { result?: unknown }).result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const record = result as Record<string, unknown>;
  if (Array.isArray(record.records)) return compactRecords(record.records);
  if (Array.isArray(record.dns_records)) return compactRecords(record.dns_records);
  return null;
}

export function reconcileSendingDns(input: {
  desired: DnsRecord[];
  existing: DnsRecord[];
  zoneName: string;
  replaceExistingAuth: boolean;
}): DnsAction[] {
  return input.desired.map((desired) => reconcileOne(desired, input.existing, input.zoneName, input.replaceExistingAuth));
}

export function twoWayDeliveryCheck(input: {
  mailDomain: string;
  workerName: string;
  catchAll: CatchAllRule | null;
  sendingEnabled: boolean;
  desired: DnsRecord[];
  existing: DnsRecord[];
  zoneName: string;
}): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  const drops = input.catchAll?.actions.some((action) => action.type === "drop") ?? false;
  if (drops || workerTarget(input.catchAll) !== input.workerName) {
    lines.push(drops
      ? "Delivery check failed: the catch-all action is drop, so inbound mail would be discarded."
      : `Delivery check failed: the catch-all is not an enabled Worker rule for ${input.workerName}.`);
    lines.push("This installer does not send mail.");
    return { ok: false, lines };
  }
  if (!input.sendingEnabled) {
    lines.push(`Delivery check failed: Email Sending is not enabled for ${input.mailDomain}.`);
    lines.push("This installer does not send mail.");
    return { ok: false, lines };
  }
  const missing = input.desired.filter((record) => !recordSatisfied(record, input.existing, input.zoneName));
  if (missing.length > 0) {
    lines.push(`Delivery check failed: sending DNS records are still missing: ${missing.map((record) => `${record.type} ${recordFqdn(record.name, input.zoneName)}`).join(", ")}.`);
    lines.push("This installer does not send mail.");
    return { ok: false, lines };
  }
  lines.push("Delivery check: the catch-all targets the Worker and the sending DNS records are present.");
  lines.push("This installer does not send mail. Finish the two-way proof with one disposable external message:");
  lines.push(`Send from an external mailbox to an active inbox at ${input.mailDomain}.`);
  lines.push("node packages/cli/dist/index.js messages list --direction inbound --state unprocessed");
  lines.push("node packages/cli/dist/index.js messages get <message-id>");
  lines.push("node packages/cli/dist/index.js messages ack <message-id>");
  lines.push('node packages/cli/dist/index.js reply <message-id> --text "Installation test reply"');
  lines.push("Confirm the external mailbox received the reply, including the spam folder, and that SPF, DKIM, and DMARC passed.");
  return { ok: true, lines };
}

export async function installEmailDns(options: InstallEmailDnsOptions): Promise<InstallResult> {
  const mailDomain = assertDomain(options.mailDomain);
  const workerName = await resolveWorkerName(options);
  const dryRun = options.dryRun === true;
  const replaceExistingAuth = options.replaceExistingAuth === true;
  const setCatchAll = options.setCatchAll === true;
  const credential = options.credential
    ? { token: options.credential, credentialSource: "api-token" as const }
    : await resolveCloudflareCredential(options.credentialSource ?? await defaultCredentialSource());
  const fetchImpl = options.fetchImpl ?? fetch;
  const api = createClient(fetchImpl, credential.token);

  const zone = await findZone(api, mailDomain);
  const workerExists = await workerExistsInAccount(api, zone.accountId, workerName);
  const routing = await api.get(`/zones/${zone.id}/email/routing`);
  const routingEnabled = routing.body?.result?.enabled === true;
  const routingRecords = compactRecords(routingRecordsOf(await api.get(`/zones/${zone.id}/email/routing/dns`)));
  const catchAllResponse = await api.get(`/zones/${zone.id}/email/routing/rules/catch_all`);
  const currentCatchAll = catchAllResponse.status === 404 ? null : parseCatchAll(catchAllResponse.body?.result);
  const explicitRules = await listRoutingRules(api, zone.id, currentCatchAll?.id);
  const intakeChange = routingEnabled
    && workerTarget(currentCatchAll) !== workerName
    && (explicitRules.length > 0 || (currentCatchAll !== null && !isDropCatchAll(currentCatchAll)));
  const zoneDns = await listDns(api, zone.id);
  const subdomains = await listSubdomains(api, zone.id);
  const preview = await api.post(`/zones/${zone.id}/email/sending/subdomains/preview`, { name: mailDomain });
  const previewRecords = compactRecords(preview.body?.result?.records);

  const blockers: string[] = [];
  if (zone.name !== mailDomain) {
    blockers.push(`Email Routing enable adds and locks MX and SPF on the zone ${zone.name}. The mail domain is ${mailDomain}. Refusing to enable routing on a parent zone.`);
  }
  if (!workerExists) {
    blockers.push(`Worker ${workerName} was not found in the account. Deploy it before enabling Email Routing so inbound mail is not dropped.`);
  }
  if (!routingEnabled && zone.name === mailDomain) {
    const foreignMx = zoneDns.filter((record) => record.type.toUpperCase() === "MX" && recordFqdn(record.name, zone.name) === zone.name && !isCloudflareMx(record.content));
    if (foreignMx.length > 0) {
      blockers.push(`Refusing to enable Email Routing while non-Cloudflare MX exists (${foreignMx.map((record) => record.content).join(", ")}). This installer does not delete DNS records. Remove that MX yourself, then re-run.`);
    }
    const routingSpf = routingRecords.filter((record) => authKind(record, zone.name) === "spf");
    const existingSpf = zoneDns.filter((record) => authKind(record, zone.name) === "spf" && recordFqdn(record.name, zone.name) === zone.name);
    const spfMatches = existingSpf.some((record) => routingSpf.some((desired) => sameRecord(desired, record, zone.name)));
    if (existingSpf.length > 1) {
      blockers.push("Refusing to enable Email Routing while more than one SPF record exists at the zone apex. This installer does not delete DNS records.");
    } else if (existingSpf.length === 1 && routingSpf.length > 0 && !spfMatches && !replaceExistingAuth) {
      blockers.push("Refusing to enable Email Routing because the existing SPF record differs from Cloudflare's routing SPF. Re-run with --replace-existing-auth to update that record in place before Email Routing is enabled. This installer does not delete the existing record.");
    }
  }
  const intakeLine = intakeChange ? intakeChangeLine(explicitRules, currentCatchAll, workerName, mailDomain, setCatchAll) : "";

  const existingSubdomain = subdomains.find((item) => item.name.toLowerCase() === mailDomain);
  const lines = [
    "Agent Post Office email DNS plan",
    `Mail domain: ${mailDomain}`,
    `Zone: ${zone.name}`,
    `Worker: ${workerName}`,
    `Mode: ${dryRun ? "dry-run" : "apply"}`,
    "",
    "Token permissions for this command:",
    PERMISSIONS,
    "",
    "This installer does not delete DNS records.",
    "Existing SPF and DMARC records are left unchanged unless --replace-existing-auth is set.",
    "Documented create-subdomain responses omit DNS records. Missing records are created through the DNS records API. Records already present and correct are skipped.",
    "",
  ];
  if (intakeLine) lines.push(intakeLine);
  if (workerTarget(currentCatchAll) === workerName) lines.push(`Skip catch-all: it already targets Worker ${workerName}.`);
  else if (intakeChange && !setCatchAll) lines.push(`Skip catch-all: --set-catch-all was not set. A drop rule is never written.`);
  else lines.push(`Set the catch-all to Worker ${workerName} before Email Routing is enabled${currentCatchAll?.actions.some((action) => action.type === "drop") ? " (replacing drop)" : ""}. A drop rule is never written.`);
  if (!routingEnabled) lines.push(`Then enable Email Routing on ${mailDomain}. Cloudflare adds and locks the MX and SPF records from GET /zones/{zone_id}/email/routing/dns.`);
  else lines.push("Skip Email Routing enable: it is already enabled.");
  for (const record of routingRecords) lines.push(`  routing ${record.type} ${recordFqdn(record.name, zone.name)} ${shownContent(record)}`);
  if (existingSubdomain?.enabled) lines.push(`Skip sending subdomain create: ${mailDomain} is already enabled.`);
  else lines.push(`Create sending subdomain ${mailDomain}.`);
  const previewActions = reconcileSendingDns({ desired: previewRecords, existing: zoneDns, zoneName: zone.name, replaceExistingAuth });
  for (const action of previewActions) lines.push(formatDnsAction(action, zone.name));
  if (blockers.length > 0) {
    lines.push("", "Blockers:");
    for (const blocker of blockers) lines.push(`- ${blocker}`);
  }
  const plan = lines.join("\n");
  options.onPlan?.(plan);
  if (dryRun || blockers.length > 0) {
    const tail = dryRun
      ? "\n\nDry run: no Email Routing, catch-all, sending subdomain, or DNS record writes were made. This installer does not send mail."
      : "\n\nNo Email Routing, catch-all, sending subdomain, or DNS record writes were made.";
    return { ok: blockers.length === 0, text: `${plan}${tail}`, credentialSource: credential.credentialSource };
  }

  let catchAllNow = currentCatchAll;
  if (workerTarget(catchAllNow) !== workerName && intakeChange && !setCatchAll) {
    return {
      ok: false,
      text: `${plan}\n\nThe catch-all was not changed. Pass --set-catch-all or this command exits 1. Email Routing was left unchanged.`,
      credentialSource: credential.credentialSource,
    };
  }
  if (workerTarget(catchAllNow) !== workerName) {
    try {
      await api.put(`/zones/${zone.id}/email/routing/rules/catch_all`, {
        enabled: true,
        name: "Agent Post Office catch-all",
        matchers: [{ type: "all" }],
        actions: [{ type: "worker", value: [workerName] }],
      });
      const verified = await api.get(`/zones/${zone.id}/email/routing/rules/catch_all`);
      catchAllNow = verified.status === 404 ? null : parseCatchAll(verified.body?.result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const note = routingEnabled
        ? "Email Routing was already enabled. Inbound mail is not safe to use until the catch-all is an enabled Worker action."
        : "Email Routing was not enabled.";
      return { ok: false, text: `${plan}\n\n${message} ${note}`, credentialSource: credential.credentialSource };
    }
  }
  if (workerTarget(catchAllNow) !== workerName) {
    const delivery = twoWayDeliveryCheck({
      mailDomain,
      workerName,
      catchAll: catchAllNow,
      sendingEnabled: false,
      desired: [],
      existing: [],
      zoneName: zone.name,
    });
    const note = routingEnabled
      ? "Email Routing was already enabled. Inbound mail is not safe to use until the catch-all is an enabled Worker action."
      : "Email Routing was not enabled.";
    return {
      ok: false,
      text: [`${plan}\n`, `Catch-all update did not leave an enabled Worker rule. ${note}`, ...delivery.lines].join("\n"),
      credentialSource: credential.credentialSource,
    };
  }

  let routingNow = routingEnabled;
  const applied: string[] = [plan, ""];
  if (!routingNow) {
    const routingSpf = routingRecords.find((record) => authKind(record, zone.name) === "spf" && recordFqdn(record.name, zone.name) === zone.name);
    const before = apexSpfRecords(zoneDns, zone.name);
    if (replaceExistingAuth && routingSpf && before.length === 1 && before[0] && !sameRecord(routingSpf, before[0], zone.name)) {
      await patchApexSpf(api, zone.id, zone.name, before[0], routingSpf);
      applied.push(`Updated TXT ${zone.name} because --replace-existing-auth was set.`);
    }
    await api.post(`/zones/${zone.id}/email/routing/dns`, { name: zone.name });
    routingNow = true;
    const after = apexSpfRecords(await listDns(api, zone.id), zone.name);
    if (after.length > 1) {
      return {
        ok: false,
        text: `${applied.join("\n")}\nEmail Routing left more than one SPF record at ${zone.name} (${after.map((record) => record.content).join("; ")}). This installer does not delete DNS records. Remove the extra SPF yourself, then re-run.`,
        credentialSource: credential.credentialSource,
      };
    }
    if (routingSpf && after.length === 1 && after[0] && !sameRecord(routingSpf, after[0], zone.name)) {
      if (!replaceExistingAuth) {
        return {
          ok: false,
          text: `${applied.join("\n")}\nThe apex SPF record still differs from Cloudflare's routing SPF. Re-run with --replace-existing-auth to update it in place. This installer does not delete DNS records.`,
          credentialSource: credential.credentialSource,
        };
      }
      await patchApexSpf(api, zone.id, zone.name, after[0], routingSpf);
      applied.push(`Updated TXT ${zone.name} because --replace-existing-auth was set.`);
    }
    if (routingSpf && after.length === 0) {
      await api.post(`/zones/${zone.id}/dns_records`, dnsWriteBody(routingSpf, zone.name));
      applied.push(`Created TXT ${zone.name}`);
    }
  }

  let subdomain = existingSubdomain ?? null;
  let createBody: unknown = null;
  if (!subdomain?.enabled) {
    const created = await api.post(`/zones/${zone.id}/email/sending/subdomains`, { name: mailDomain });
    createBody = created.body;
    const tag = typeof created.body?.result?.tag === "string" ? created.body.result.tag : "";
    assertSubdomainTag(tag);
    subdomain = { tag, name: mailDomain, enabled: created.body?.result?.enabled !== false };
  }
  const returned = recordsFromSubdomainCreate(createBody);
  let desired = returned;
  if (!desired) {
    if (!subdomain) throw new InstallError("Sending subdomain was not created.");
    assertSubdomainTag(subdomain.tag);
    desired = compactRecords(await listPages(api, `/zones/${zone.id}/email/sending/subdomains/${encodeURIComponent(subdomain.tag)}/dns`));
  }
  let latestDns = await listDns(api, zone.id);
  const actions = reconcileSendingDns({ desired, existing: latestDns, zoneName: zone.name, replaceExistingAuth });
  for (const action of actions) {
    if (action.kind === "create-dns") {
      const created = await api.post(`/zones/${zone.id}/dns_records`, dnsWriteBody(action.record, zone.name));
      const parsed = parseDnsRecord(created.body?.result) ?? action.record;
      latestDns.push(parsed);
      applied.push(`Created ${parsed.type} ${recordFqdn(parsed.name, zone.name)}`);
    } else if (action.kind === "patch-dns") {
      if (!action.existing.id) throw new InstallError(`Refusing to overwrite ${action.record.name} without a DNS record id.`);
      assertIdentifier(action.existing.id, "DNS record id");
      await api.patch(`/zones/${zone.id}/dns_records/${action.existing.id}`, dnsWriteBody(action.record, zone.name));
      applied.push(`Updated ${action.record.type} ${recordFqdn(action.record.name, zone.name)} because --replace-existing-auth was set.`);
    } else {
      applied.push(formatDnsAction(action, zone.name));
    }
  }
  const delivery = twoWayDeliveryCheck({
    mailDomain,
    workerName,
    catchAll: catchAllNow,
    sendingEnabled: subdomain.enabled,
    desired,
    existing: latestDns,
    zoneName: zone.name,
  });
  applied.push("", ...delivery.lines);
  return { ok: delivery.ok && routingNow, text: applied.join("\n"), credentialSource: credential.credentialSource };
}

function reconcileOne(desired: DnsRecord, existing: DnsRecord[], zoneName: string, replaceExistingAuth: boolean): DnsAction {
  const kind = authKind(desired, zoneName);
  const name = recordFqdn(desired.name, zoneName);
  if (kind === "spf" || kind === "dmarc") {
    const sameName = existing.filter((record) => recordFqdn(record.name, zoneName) === name && (kind === "spf" ? authKind(record, zoneName) === "spf" : record.type.toUpperCase() === "TXT"));
    const match = sameName.find((record) => sameRecord(desired, record, zoneName));
    if (match) return { kind: "skip-dns", record: desired, reason: "already present" };
    const current = sameName[0];
    if (current && replaceExistingAuth) return { kind: "patch-dns", record: desired, existing: current, reason: `replace existing ${kind}` };
    if (current) return { kind: "keep-existing-auth", record: desired, existing: current, reason: `kept existing ${kind}` };
    return { kind: "create-dns", record: desired };
  }
  const match = existing.find((record) => sameRecord(desired, record, zoneName));
  if (match) return { kind: "skip-dns", record: desired, reason: "already present" };
  if (isDkimName(name) && existing.some((record) => record.type.toUpperCase() === "TXT" && recordFqdn(record.name, zoneName) === name)) {
    return { kind: "conflict-dns", record: desired, reason: "a different TXT record is already at the DKIM name" };
  }
  return { kind: "create-dns", record: desired };
}

function formatDnsAction(action: DnsAction, zoneName: string): string {
  const name = recordFqdn(action.record.name, zoneName);
  if (action.kind === "create-dns") return `Create ${action.record.type} ${name} ${shownContent(action.record)}`;
  if (action.kind === "skip-dns") return `Skip ${action.record.type} ${name}: ${action.reason}`;
  if (action.kind === "keep-existing-auth") return `Keep existing ${action.record.type} ${name}: ${action.reason}`;
  if (action.kind === "patch-dns") return `Update ${action.record.type} ${name}: ${action.reason}`;
  return `Conflict ${action.record.type} ${name}: ${action.reason}`;
}

function recordSatisfied(desired: DnsRecord, existing: DnsRecord[], zoneName: string): boolean {
  const kind = authKind(desired, zoneName);
  const name = recordFqdn(desired.name, zoneName);
  if (kind === "spf") return existing.some((record) => authKind(record, zoneName) === "spf" && recordFqdn(record.name, zoneName) === name);
  if (kind === "dmarc") return existing.some((record) => record.type.toUpperCase() === "TXT" && recordFqdn(record.name, zoneName) === name);
  return existing.some((record) => sameRecord(desired, record, zoneName));
}

function sameRecord(desired: DnsRecord, existing: DnsRecord, zoneName: string): boolean {
  if (desired.type.toUpperCase() !== existing.type.toUpperCase()) return false;
  if (recordFqdn(desired.name, zoneName) !== recordFqdn(existing.name, zoneName)) return false;
  if (desired.type.toUpperCase() === "MX" && (desired.priority ?? 0) !== (existing.priority ?? 0)) return false;
  return comparableContent(desired) === comparableContent(existing);
}

export function recordFqdn(name: string, zoneName: string): string {
  const zone = zoneName.toLowerCase().replace(/\.$/, "");
  const trimmed = name.trim().replace(/\.$/, "").toLowerCase();
  if (trimmed === "@" || trimmed === "" || trimmed === zone) return zone;
  if (trimmed.endsWith(`.${zone}`)) return trimmed;
  return `${trimmed}.${zone}`;
}

function comparableContent(record: DnsRecord): string {
  const type = record.type.toUpperCase();
  if (type === "TXT") {
    const content = normalizeTxtContent(record.content);
    if (isSpfContent(content) || isDmarcContent(content)) return content.toLowerCase();
    return content;
  }
  return record.content.trim().replace(/\.$/, "").toLowerCase();
}

function joinTxtCharacterStrings(input: string): string {
  let index = 0;
  let joined = "";
  while (index < input.length) {
    while (index < input.length && /\s/.test(input[index] ?? "")) index += 1;
    if (index >= input.length) break;
    if (input[index] === '"') {
      index += 1;
      while (index < input.length) {
        const char = input[index] ?? "";
        if (char === "\\") {
          const next = input[index + 1];
          if (next === undefined) {
            joined += "\\";
            index += 1;
            break;
          }
          const decimal = input.slice(index + 1, index + 4);
          if (/^[0-9]{3}$/.test(decimal)) {
            joined += String.fromCharCode(Number(decimal));
            index += 4;
            continue;
          }
          joined += next;
          index += 2;
          continue;
        }
        if (char === '"') {
          index += 1;
          break;
        }
        joined += char;
        index += 1;
      }
      continue;
    }
    while (index < input.length && !/\s/.test(input[index] ?? "")) {
      joined += input[index];
      index += 1;
    }
  }
  return joined;
}

function isDropCatchAll(rule: CatchAllRule): boolean {
  return rule.actions.length === 1 && rule.actions[0]?.type === "drop";
}

function intakeChangeLine(rules: { name: string }[], catchAll: CatchAllRule | null, workerName: string, mailDomain: string, setCatchAll: boolean): string {
  const flag = setCatchAll
    ? "--set-catch-all is set, so this command will make that change."
    : "Pass --set-catch-all to make that change. Without --set-catch-all this command exits 1 and does not change the catch-all.";
  if (rules.length > 0) {
    return `Intake change: Email Routing is already enabled and ${rules.length} custom routing rule(s) exist (${rules.map((rule) => rule.name).join(", ")}). The catch-all is ${catchAllState(catchAll)}. Pointing it at Worker ${workerName} would accept mail for every address at ${mailDomain}, not only those rules. ${flag}`;
  }
  return `Intake change: Email Routing is already enabled. The catch-all is ${catchAllState(catchAll)}, not Worker ${workerName}. Replacing it would change where mail for every address at ${mailDomain} is delivered. ${flag}`;
}

function catchAllState(rule: CatchAllRule | null): string {
  if (!rule) return "missing";
  const action = rule.actions.length === 1 ? rule.actions[0]?.type : undefined;
  if (action === "drop") return rule.enabled ? "drop" : "a disabled drop rule";
  if (action === "forward") return rule.enabled ? "forward" : "a disabled forward rule";
  if (action === "worker") return rule.enabled ? "a different Worker" : "a disabled Worker rule";
  if (!rule.enabled) return "disabled";
  return "not the Worker";
}

function shownContent(record: DnsRecord): string {
  return record.type.toUpperCase() === "MX" ? `${record.priority ?? 0} ${record.content}` : record.content;
}

function authKind(record: DnsRecord, zoneName: string): "spf" | "dmarc" | null {
  if (record.type.toUpperCase() !== "TXT") return null;
  const name = recordFqdn(record.name, zoneName);
  if (name === `_dmarc.${zoneName.toLowerCase()}` || isDmarcContent(record.content)) return "dmarc";
  if (isSpfContent(record.content)) return "spf";
  return null;
}

function isSpfContent(content: string): boolean {
  return /^v=spf1(\s|$)/i.test(content.trim().replace(/^"|"$/g, ""));
}

function isDmarcContent(content: string): boolean {
  return /^v=dmarc1(\s|;|$)/i.test(content.trim().replace(/^"|"$/g, ""));
}

function isDkimName(name: string): boolean {
  return name.includes("._domainkey.") || name.startsWith("_domainkey.");
}

function isCloudflareMx(content: string): boolean {
  return content.trim().replace(/\.$/, "").toLowerCase().endsWith(".mx.cloudflare.net");
}

function workerTarget(rule: CatchAllRule | null): string | null {
  if (!rule?.enabled || rule.actions.length !== 1) return null;
  const action = rule.actions[0];
  if (!action || action.type !== "worker") return null;
  if (typeof action.value === "string") return action.value;
  if (Array.isArray(action.value) && action.value.length === 1 && action.value[0]) return action.value[0];
  return null;
}

function dnsWriteBody(record: DnsRecord, zoneName: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    type: record.type.toUpperCase(),
    name: recordFqdn(record.name, zoneName),
    content: record.content,
    ttl: record.ttl ?? 1,
  };
  if (body.type === "MX" || body.type === "URI" || body.type === "SRV") body.priority = record.priority ?? 0;
  return body;
}

function compactRecords(value: unknown): DnsRecord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = parseDnsRecord(item);
    return record ? [record] : [];
  });
}

function parseDnsRecord(value: unknown): DnsRecord | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.type !== "string" || typeof record.name !== "string" || typeof record.content !== "string") return null;
  return {
    id: typeof record.id === "string" ? record.id : undefined,
    type: record.type,
    name: record.name,
    content: record.content,
    ttl: typeof record.ttl === "number" ? record.ttl : undefined,
    priority: typeof record.priority === "number" ? record.priority : undefined,
  };
}

function parseCatchAll(value: unknown): CatchAllRule | null {
  if (!value || typeof value !== "object") return null;
  const rule = value as Record<string, unknown>;
  if (!Array.isArray(rule.actions)) return null;
  const actions = rule.actions.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const action = item as Record<string, unknown>;
    if (typeof action.type !== "string") return [];
    const raw = action.value;
    const value = typeof raw === "string" || (Array.isArray(raw) && raw.every((entry) => typeof entry === "string")) ? raw as string[] | string : undefined;
    return [{ type: action.type, value }];
  });
  const matchers = Array.isArray(rule.matchers)
    ? rule.matchers.flatMap((item) => {
      if (!item || typeof item !== "object" || typeof (item as { type?: unknown }).type !== "string") return [];
      return [{ type: (item as { type: string }).type }];
    })
    : [{ type: "all" }];
  const id = typeof rule.id === "string" ? rule.id : typeof rule.tag === "string" ? rule.tag : undefined;
  return { id, enabled: rule.enabled === true, matchers: matchers.length > 0 ? matchers : [{ type: "all" }], actions };
}

function routingRecordsOf(response: CfResponse): unknown {
  return response.body?.result;
}

interface ZoneMatch {
  id: string;
  name: string;
  accountId: string;
}

interface SubdomainRow {
  tag: string;
  name: string;
  enabled: boolean;
}

async function findZone(api: CfClient, mailDomain: string): Promise<ZoneMatch> {
  const labels = mailDomain.split(".");
  for (let index = 0; index <= labels.length - 2; index += 1) {
    const name = labels.slice(index).join(".");
    const response = await api.get(`/zones?name=${encodeURIComponent(name)}&per_page=50`);
    const zones = Array.isArray(response.body?.result) ? response.body.result : [];
    const match = zones.find((zone: { name?: string }) => zone.name?.toLowerCase() === name);
    if (!match) continue;
    const id = typeof match.id === "string" ? match.id : "";
    const accountId = typeof match.account?.id === "string" ? match.account.id : "";
    assertIdentifier(id, "zone id");
    assertIdentifier(accountId, "account id");
    return { id, name, accountId };
  }
  throw new InstallError(`No Cloudflare zone found for ${mailDomain}.`);
}

async function workerExistsInAccount(api: CfClient, accountId: string, workerName: string): Promise<boolean> {
  const response = await api.get(`/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}`);
  return response.status !== 404;
}

async function listDns(api: CfClient, zoneId: string): Promise<DnsRecord[]> {
  const records: DnsRecord[] = [];
  for (let page = 1; page <= 50; page += 1) {
    const response = await api.get(`/zones/${zoneId}/dns_records?per_page=100&page=${page}`);
    const batch = compactRecords(response.body?.result);
    records.push(...batch);
    const total = Number(response.body?.result_info?.total_pages ?? 1);
    if (page >= total || batch.length === 0) break;
  }
  return records;
}

function apexSpfRecords(records: DnsRecord[], zoneName: string): DnsRecord[] {
  return records.filter((record) => authKind(record, zoneName) === "spf" && recordFqdn(record.name, zoneName) === zoneName.toLowerCase());
}

async function patchApexSpf(api: CfClient, zoneId: string, zoneName: string, existing: DnsRecord, desired: DnsRecord): Promise<void> {
  if (!existing.id) throw new InstallError("Refusing to overwrite the apex SPF record without a DNS record id.");
  assertIdentifier(existing.id, "DNS record id");
  await api.patch(`/zones/${zoneId}/dns_records/${existing.id}`, dnsWriteBody(desired, zoneName));
}

async function listPages(api: CfClient, path: string): Promise<unknown[]> {
  const rows: unknown[] = [];
  const joiner = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= 50; page += 1) {
    const response = await api.get(`${path}${joiner}per_page=100&page=${page}`);
    const batch = Array.isArray(response.body?.result) ? response.body.result : [];
    rows.push(...batch);
    const reported = response.body?.result_info?.total_pages;
    const total = typeof reported === "number" && reported > 0 ? reported : 1;
    if (page >= total) break;
  }
  return rows;
}

async function listRoutingRules(api: CfClient, zoneId: string, catchAllId: string | undefined): Promise<{ name: string }[]> {
  const rows = await listPages(api, `/zones/${zoneId}/email/routing/rules`);
  return rows.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id : typeof row.tag === "string" ? row.tag : undefined;
    if (catchAllId && id === catchAllId) return [];
    if (matchersAreCatchAll(row.matchers)) return [];
    return [{ name: routingRuleDisplayName(row) }];
  });
}

function matchersAreCatchAll(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((item) => Boolean(item) && typeof item === "object" && (item as { type?: unknown }).type === "all");
}

function routingRuleDisplayName(row: Record<string, unknown>): string {
  if (typeof row.name === "string" && row.name.trim().length > 0) return row.name.trim();
  const matchers = Array.isArray(row.matchers) ? row.matchers : [];
  for (const item of matchers) {
    if (!item || typeof item !== "object") continue;
    const matcher = item as { type?: unknown; field?: unknown; value?: unknown };
    if (matcher.type === "literal" && matcher.field === "to" && typeof matcher.value === "string" && matcher.value.length > 0) return matcher.value;
  }
  return "unnamed rule";
}

async function listSubdomains(api: CfClient, zoneId: string): Promise<SubdomainRow[]> {
  const rows = await listPages(api, `/zones/${zoneId}/email/sending/subdomains`);
  return rows.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as { tag?: unknown; name?: unknown; enabled?: unknown };
    if (typeof row.tag !== "string" || typeof row.name !== "string") return [];
    return [{ tag: row.tag, name: row.name, enabled: row.enabled === true }];
  });
}

async function resolveCloudflareCredential(source: CredentialSource): Promise<{ token: string; credentialSource: "api-token" | "wrangler-login" }> {
  const fromEnv = source.env.CLOUDFLARE_API_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, credentialSource: "api-token" };
  const path = wranglerOauthConfigPath(source.home, source.env.XDG_CONFIG_HOME, source.legacyDirExists);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new InstallError("Set CLOUDFLARE_API_TOKEN or run npx wrangler login. No Cloudflare credential was found.");
  }
  const token = oauthTokenFromToml(text);
  if (!token) throw new InstallError("The Wrangler login file had no oauth_token. Run npx wrangler login or set CLOUDFLARE_API_TOKEN.");
  return { token, credentialSource: "wrangler-login" };
}

async function defaultCredentialSource(): Promise<CredentialSource> {
  const home = homedir();
  let legacyDirExists = false;
  try {
    legacyDirExists = (await stat(join(home, ".wrangler"))).isDirectory();
  } catch {
    legacyDirExists = false;
  }
  return { home, env: process.env, legacyDirExists };
}

const defaultWranglerConfigPath = "packages/worker/wrangler.jsonc";

function missingWorkerMessage(): string {
  return 'Missing Worker name. config:generate writes "name" in packages/worker/wrangler.jsonc from --worker-name, or agentpostoffice when that flag is omitted. It does not derive a name from the mail domain. Pass it explicitly: npm run dns:install -- --mail-domain example.com --worker-name <name>';
}

async function resolveWorkerName(options: InstallEmailDnsOptions): Promise<string> {
  if (typeof options.workerName === "string" && options.workerName.length > 0) {
    assertWorkerName(options.workerName);
    return options.workerName;
  }
  const text = options.wranglerConfigText !== undefined
    ? options.wranglerConfigText
    : await readWranglerConfig(options.wranglerConfigPath ?? defaultWranglerConfigPath);
  if (text == null) throw new InstallError(missingWorkerMessage());
  let name: string | null;
  try {
    name = workerNameFromWranglerConfig(text);
  } catch {
    throw new InstallError(`${missingWorkerMessage()} The wrangler config was not valid JSON.`);
  }
  if (!name) throw new InstallError(missingWorkerMessage());
  assertWorkerName(name);
  return name;
}

async function readWranglerConfig(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw error;
  }
}

function assertDomain(value: string): string {
  const domain = value.trim().toLowerCase().replace(/\.$/, "");
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(domain)) {
    throw new InstallError(`Invalid mail domain: ${value}`);
  }
  return domain;
}

function assertWorkerName(value: string): void {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(value)) throw new InstallError(`Invalid Worker name: ${value}`);
}

function assertIdentifier(value: string, label: string): void {
  if (!/^[a-f0-9]{32}$/.test(value)) throw new InstallError(`Unexpected ${label} from Cloudflare.`);
}

function assertSubdomainTag(value: string): void {
  // SubdomainCreateResponse.tag is a string with maxLength 32 and no hex pattern.
  // https://developers.cloudflare.com/api/resources/email_sending/subresources/subdomains/methods/create/
  if (!/^[\w-]{1,32}$/.test(value)) throw new InstallError("Unexpected sending subdomain id from Cloudflare.");
}

interface CfResponse {
  status: number;
  body: { result?: any; result_info?: { total_pages?: number }; success?: boolean; errors?: { message?: string }[] } | null;
}

interface CfClient {
  get(path: string): Promise<CfResponse>;
  post(path: string, body: unknown): Promise<CfResponse>;
  put(path: string, body: unknown): Promise<CfResponse>;
  patch(path: string, body: unknown): Promise<CfResponse>;
}

function createClient(fetchImpl: typeof fetch, token: string): CfClient {
  async function call(method: string, path: string, body?: unknown): Promise<CfResponse> {
    const response = await fetchImpl(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: CfResponse["body"] = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as CfResponse["body"];
      } catch {
        parsed = null;
      }
    }
    if (response.status !== 404 && (!response.ok || parsed?.success === false)) {
      const message = parsed?.errors?.map((error) => error.message).filter((item): item is string => Boolean(item)).join("; ") || `HTTP ${response.status}`;
      throw new InstallError(`${method} ${path.split("?")[0]} failed: ${message}`);
    }
    return { status: response.status, body: parsed };
  }
  return {
    get: (path) => call("GET", path),
    post: (path, body) => call("POST", path, body),
    put: (path, body) => call("PUT", path, body),
    patch: (path, body) => call("PATCH", path, body),
  };
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.has("help")) {
    process.stdout.write("Usage: npm run dns:install -- --mail-domain example.com [--dry-run] [--replace-existing-auth] [--set-catch-all] [--worker-name <name>]\n");
    return;
  }
  const mailDomain = flags.get("mail-domain");
  if (typeof mailDomain !== "string") throw new InstallError("Missing --mail-domain");
  const workerName = flags.get("worker-name");
  const result = await installEmailDns({
    mailDomain,
    workerName: typeof workerName === "string" ? workerName : undefined,
    dryRun: flags.has("dry-run"),
    replaceExistingAuth: flags.has("replace-existing-auth"),
    setCatchAll: flags.has("set-catch-all"),
  });
  process.stdout.write(`${result.text}\n`);
  if (!result.ok) process.exitCode = 1;
}

function parseFlags(args: string[]): Map<string, string | true> {
  const flags = new Map<string, string | true>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg?.startsWith("--")) throw new InstallError(`Unexpected argument: ${arg}`);
    const name = arg.slice(2);
    const next = args[index + 1];
    if (name === "dry-run" || name === "replace-existing-auth" || name === "set-catch-all" || name === "help") {
      flags.set(name, true);
      continue;
    }
    if (!next || next.startsWith("--")) throw new InstallError(`Missing value for --${name}`);
    flags.set(name, next);
    index += 1;
  }
  return flags;
}

const invokedDirectly = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (invokedDirectly) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
