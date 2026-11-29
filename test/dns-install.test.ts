import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  installEmailDns,
  normalizeTxtContent,
  oauthTokenFromToml,
  reconcileSendingDns,
  recordsFromSubdomainCreate,
  twoWayDeliveryCheck,
  workerNameFromWranglerConfig,
  wranglerOauthConfigPath,
  type CatchAllRule,
  type DnsRecord,
} from "../tools/dns-install.js";

const ZONE_ID = "00000000000000000000000000000001";
const ACCOUNT_ID = "00000000000000000000000000000002";
const CATCH_ALL_ID = "00000000000000000000000000000003";
const SUBDOMAIN_ID = "aabbccdd11223344aabbccdd11223344";
const TOKEN = "cf-test-token";

const ROUTING_RECORDS: DnsRecord[] = [
  { type: "MX", name: "example.com", content: "route1.mx.cloudflare.net", priority: 10, ttl: 1 },
  { type: "MX", name: "example.com", content: "route2.mx.cloudflare.net", priority: 20, ttl: 1 },
  { type: "TXT", name: "example.com", content: "v=spf1 include:_spf.mx.cloudflare.net ~all", ttl: 1 },
];

const SENDING_RECORDS: DnsRecord[] = [
  { type: "MX", name: "cf-bounce.example.com", content: "route1.mx.cloudflare.net", priority: 10, ttl: 1 },
  { type: "MX", name: "cf-bounce.example.com", content: "route2.mx.cloudflare.net", priority: 20, ttl: 1 },
  { type: "MX", name: "cf-bounce.example.com", content: "route3.mx.cloudflare.net", priority: 30, ttl: 1 },
  { type: "TXT", name: "cf-bounce.example.com", content: "v=spf1 include:_spf.mx.cloudflare.net ~all", ttl: 1 },
  { type: "TXT", name: "cf-bounce._domainkey.example.com", content: "v=DKIM1; p=aaaa", ttl: 1 },
  { type: "TXT", name: "_dmarc.example.com", content: "v=DMARC1; p=none", ttl: 1 },
];

const DOCUMENTED_CREATE_RESPONSE = {
  success: true,
  errors: [],
  messages: [],
  result: {
    enabled: true,
    name: "example.com",
    tag: SUBDOMAIN_ID,
    created: "2014-01-02T02:20:00Z",
    dkim_selector: "cf-bounce",
    drop_suppressed_recipients: false,
    modified: "2014-01-02T02:20:00Z",
    preview_enabled: true,
    return_path_domain: "cf-bounce.example.com",
  },
};

function envelope(result: unknown, resultInfo?: Record<string, number>) {
  return {
    success: true,
    errors: [],
    messages: [],
    result,
    ...(resultInfo ? { result_info: resultInfo } : {}),
  };
}

function catchAll(type: string, enabled = true, worker = "agentpostoffice"): CatchAllRule & { id: string; name: string } {
  const value = type === "worker" ? [worker] : type === "forward" ? ["alias@example.com"] : undefined;
  return {
    id: CATCH_ALL_ID,
    name: "",
    enabled,
    matchers: [{ type: "all" }],
    actions: [{ type, ...(value ? { value } : {}) }],
  };
}

function literalRule(localPart: string, name = ""): Record<string, unknown> {
  return {
    id: `rule-${localPart}`,
    name,
    enabled: true,
    matchers: [{ type: "literal", field: "to", value: `${localPart}@example.com` }],
    actions: [{ type: "worker", value: ["agentpostoffice"] }],
  };
}

describe("installation docs", () => {
  it("tells a new user the default command, permissions, and remaining manual steps", async () => {
    const install = await readFile("docs/INSTALL.md", "utf8");
    const reference = await readFile("docs/INSTALL-REFERENCE.md", "utf8");
    const packageDocument = JSON.parse(await readFile("package.json", "utf8")) as { scripts?: Record<string, string> };
    expect(packageDocument.scripts?.["dns:install"]).toBe("tsx tools/dns-install.ts");
    expect(install).toContain("npm run dns:install -- --mail-domain example.com --dry-run");
    expect(install).toContain("npm run dns:install -- --mail-domain example.com");
    expect(install).toContain("Email Sending: Edit");
    expect(install).toContain("DNS: Edit");
    expect(install).toContain("DNS: Read");
    expect(install).toContain("Zone Settings: Edit");
    expect(install).toContain("Email Routing Rules: Edit");
    expect(install).toContain("--replace-existing-auth");
    expect(install).toContain("does not delete DNS records");
    expect(install).toContain("The catch-all is set before Email Routing is enabled.");
    expect(install).toContain("https://developers.cloudflare.com/api/resources/email_sending/subresources/subdomains/methods/create/");
    expect(reference).toContain("The catch-all is set before Email Routing is enabled.");
    expect(install).toContain("messages list --direction inbound --state unprocessed");
    expect(reference).toContain("does not include DNS records");
    expect(reference).toContain("npm run dns:install -- --mail-domain \"$MAIL_DOMAIN\" --dry-run");
    expect(reference).toContain("sets the catch-all Worker rule before enabling Email Routing");
    expect(reference).not.toContain("mail.example.com");
    expect(reference).toContain("--set-catch-all");
  });
});

describe("Email Sending create-subdomain response", () => {
  it("treats the documented subdomain object as having no DNS records", () => {
    expect(recordsFromSubdomainCreate(DOCUMENTED_CREATE_RESPONSE)).toBeNull();
  });

  it("returns records when a create response includes them", () => {
    const withRecords = {
      ...DOCUMENTED_CREATE_RESPONSE,
      result: { ...DOCUMENTED_CREATE_RESPONSE.result, records: SENDING_RECORDS },
    };
    expect(recordsFromSubdomainCreate(withRecords)).toEqual(SENDING_RECORDS);
  });
});

describe("sending DNS reconciliation", () => {
  it("creates missing records and skips exact matches on a re-run", () => {
    const first = reconcileSendingDns({
      desired: SENDING_RECORDS,
      existing: [],
      zoneName: "example.com",
      replaceExistingAuth: false,
    });
    expect(first.filter((action) => action.kind === "create-dns")).toHaveLength(SENDING_RECORDS.length);
    expect(first.some((action) => action.kind === "delete-dns")).toBe(false);

    const second = reconcileSendingDns({
      desired: SENDING_RECORDS,
      existing: SENDING_RECORDS,
      zoneName: "example.com",
      replaceExistingAuth: false,
    });
    expect(second.every((action) => action.kind === "skip-dns")).toBe(true);
    expect(second.some((action) => action.kind === "delete-dns")).toBe(false);
  });

  it("keeps an existing DMARC or SPF record unless replace is explicit", () => {
    const existing: DnsRecord[] = [
      { id: "spf1", type: "TXT", name: "cf-bounce.example.com", content: "v=spf1 include:_spf.google.com ~all", ttl: 1 },
      { id: "dmarc1", type: "TXT", name: "_dmarc.example.com", content: "v=DMARC1; p=reject; rua=mailto:dmarc@example.com", ttl: 1 },
    ];
    const kept = reconcileSendingDns({
      desired: SENDING_RECORDS,
      existing,
      zoneName: "example.com",
      replaceExistingAuth: false,
    });
    expect(kept.filter((action) => action.kind === "keep-existing-auth").map((action) => action.record.name).sort()).toEqual([
      "_dmarc.example.com",
      "cf-bounce.example.com",
    ]);
    expect(kept.some((action) => action.kind === "create-dns" && action.record.name === "_dmarc.example.com")).toBe(false);
    expect(kept.some((action) => action.kind === "patch-dns")).toBe(false);
    expect(kept.some((action) => action.kind === "delete-dns")).toBe(false);

    const replaced = reconcileSendingDns({
      desired: SENDING_RECORDS,
      existing,
      zoneName: "example.com",
      replaceExistingAuth: true,
    });
    expect(replaced.filter((action) => action.kind === "patch-dns")).toHaveLength(2);
    expect(replaced.some((action) => action.kind === "delete-dns")).toBe(false);
  });

  it("does not add a second TXT at a DKIM name that already has different content", () => {
    const actions = reconcileSendingDns({
      desired: SENDING_RECORDS,
      existing: [{ type: "TXT", name: "cf-bounce._domainkey.example.com", content: "v=DKIM1; p=bbbb", ttl: 1 }],
      zoneName: "example.com",
      replaceExistingAuth: false,
    });
    const dkim = actions.find((action) => action.record.name === "cf-bounce._domainkey.example.com");
    expect(dkim?.kind).toBe("conflict-dns");
    expect(actions.some((action) => action.kind === "delete-dns")).toBe(false);
  });

  it("joins chunked DKIM TXT character-strings and still conflicts on a different key", () => {
    const desired = SENDING_RECORDS.find((record) => record.name.includes("_domainkey"));
    expect(desired).toBeDefined();
    if (!desired) return;
    const same = reconcileSendingDns({
      desired: [desired],
      existing: [{ type: "TXT", name: desired.name, content: '"v=DKIM1; p=aa" "aa"', ttl: 1 }],
      zoneName: "example.com",
      replaceExistingAuth: false,
    });
    expect(same[0]?.kind).toBe("skip-dns");
    expect(normalizeTxtContent('"say \\"hi\\""')).toBe('say "hi"');
    expect(normalizeTxtContent('"v=DKIM1; p=aa" "aa"')).toBe("v=DKIM1; p=aaaa");

    const different = reconcileSendingDns({
      desired: [desired],
      existing: [{ type: "TXT", name: desired.name, content: '"v=DKIM1; p=bb" "bb"', ttl: 1 }],
      zoneName: "example.com",
      replaceExistingAuth: false,
    });
    expect(different[0]?.kind).toBe("conflict-dns");
    expect(different.some((action) => action.kind === "create-dns")).toBe(false);
  });
});

describe("two-way delivery check", () => {
  it("fails closed when the catch-all would drop mail", () => {
    const result = twoWayDeliveryCheck({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      catchAll: catchAll("drop"),
      sendingEnabled: true,
      desired: SENDING_RECORDS,
      existing: SENDING_RECORDS,
      zoneName: "example.com",
    });
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toMatch(/drop/i);
  });

  it("passes when the Worker catch-all is enabled and prints the existing CLI proof", () => {
    const result = twoWayDeliveryCheck({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      catchAll: catchAll("worker"),
      sendingEnabled: true,
      desired: SENDING_RECORDS,
      existing: SENDING_RECORDS,
      zoneName: "example.com",
    });
    expect(result.ok).toBe(true);
    const text = result.lines.join("\n");
    expect(text).toContain("messages list --direction inbound --state unprocessed");
    expect(text).toContain("messages ack <message-id>");
    expect(text).toContain('reply <message-id> --text "Installation test reply"');
    expect(text).toMatch(/does not send mail/i);
  });
});

describe("Wrangler or token credential", () => {
  it("reads a quoted oauth_token and prefers the legacy Wrangler directory when it exists", () => {
    expect(oauthTokenFromToml('oauth_token = "oauth-test-value"\nexpiration_time = "2026-01-01T00:00:00Z"\n')).toBe("oauth-test-value");
    expect(wranglerOauthConfigPath("/home/operator", undefined, true)).toBe("/home/operator/.wrangler/config/default.toml");
    expect(wranglerOauthConfigPath("/home/operator", undefined, false)).toBe("/home/operator/.config/.wrangler/config/default.toml");
    expect(wranglerOauthConfigPath("/home/operator", "/xdg", false)).toBe("/xdg/.wrangler/config/default.toml");
  });

  it("loads the token from a Wrangler login file without printing it", async () => {
    const home = await mkdtemp(join(tmpdir(), "apo-dns-"));
    const configDir = join(home, ".config", ".wrangler", "config");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "default.toml"), 'oauth_token = "oauth-test-value"\n', { mode: 0o600 });
    const calls: string[] = [];
    const result = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: true,
      credentialSource: { home, env: {}, legacyDirExists: false },
      fetchImpl: mockFetch({ createReturnsRecords: false, dnsAlreadyPresent: false }, calls),
      onPlan: () => undefined,
    });
    expect(result.credentialSource).toBe("wrangler-login");
    expect(result.text.includes("oauth-test-value")).toBe(false);
    expect(calls.some((call) => call.includes("oauth-test-value"))).toBe(false);
  });
});

describe("dns installer", () => {
  it("prints the plan and performs no writes on --dry-run", async () => {
    const calls: string[] = [];
    const result = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: true,
      credential: TOKEN,
      fetchImpl: mockFetch({ createReturnsRecords: false, dnsAlreadyPresent: false }, calls),
    });
    expect(result.ok).toBe(true);
    expect(result.text).toContain("Mail domain: example.com");
    expect(result.text).toContain("dry-run");
    expect(result.text).toContain("Email Sending: Edit");
    expect(result.text).toContain("does not delete DNS records");
    expect(calls.some((call) => call.startsWith("POST /zones/") && call.includes("/email/sending/subdomains/preview"))).toBe(true);
    expect(mutatingCalls(calls)).toEqual([]);
  });

  it("creates missing sending records from GET dns when create returns no records", async () => {
    const calls: string[] = [];
    const result = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({ createReturnsRecords: false, dnsAlreadyPresent: false }, calls),
    });
    expect(result.ok).toBe(true);
    const catchAllAt = calls.findIndex((call) => call.startsWith("PUT ") && call.includes("/rules/catch_all"));
    const routingAt = calls.findIndex((call) => call.startsWith("POST /zones/") && call.includes("/email/routing/dns"));
    expect(catchAllAt).toBeGreaterThanOrEqual(0);
    expect(routingAt).toBeGreaterThan(catchAllAt);
    expect(calls.filter((call) => call.startsWith("POST /zones/") && call.includes("/email/routing/dns"))).toHaveLength(1);
    expect(calls.filter((call) => call.startsWith("PUT ") && call.includes("/rules/catch_all"))).toHaveLength(1);
    expect(calls.filter((call) => call.startsWith(`POST /zones/${ZONE_ID}/email/sending/subdomains `))).toHaveLength(1);
    expect(calls.some((call) => call.startsWith(`GET /zones/${ZONE_ID}/email/sending/subdomains/${SUBDOMAIN_ID}/dns`))).toBe(true);
    const created = calls.filter((call) => call.startsWith("POST /zones/" + ZONE_ID + "/dns_records "));
    expect(created).toHaveLength(SENDING_RECORDS.length);
    expect(created.some((call) => call.includes("v=DKIM1; p=real"))).toBe(true);
    expect(created.some((call) => call.includes("v=DKIM1; p=preview"))).toBe(false);
    expect(calls.some((call) => call.startsWith("DELETE "))).toBe(false);
    expect(result.text).toContain("messages list --direction inbound --state unprocessed");
    expect(result.text.includes(TOKEN)).toBe(false);
  });

  it("creates records returned by create when they are missing, and skips them when create already wrote them", async () => {
    const missing: string[] = [];
    const missingResult = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({ createReturnsRecords: true, dnsAlreadyPresent: false }, missing),
    });
    expect(missingResult.ok).toBe(true);
    expect(missing.some((call) => call === `GET /zones/${ZONE_ID}/email/sending/subdomains/${SUBDOMAIN_ID}/dns`)).toBe(false);
    expect(missing.filter((call) => call.startsWith("POST /zones/" + ZONE_ID + "/dns_records "))).toHaveLength(SENDING_RECORDS.length);

    const present: string[] = [];
    const presentResult = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({ createReturnsRecords: true, dnsAlreadyPresent: true, alreadyOnboarded: true }, present),
    });
    expect(presentResult.ok).toBe(true);
    expect(mutatingCalls(present)).toEqual([]);
    expect(present.some((call) => call.startsWith("DELETE "))).toBe(false);
  });

  it("refuses to enable routing over a foreign MX or a different SPF, and never deletes them", async () => {
    const calls: string[] = [];
    const result = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({
        createReturnsRecords: false,
        dnsAlreadyPresent: false,
        existing: [
          { id: "mx-old", type: "MX", name: "example.com", content: "mx.example.net", priority: 10, ttl: 1 },
          { id: "spf-old", type: "TXT", name: "example.com", content: "v=spf1 include:_spf.google.com ~all", ttl: 1 },
        ],
      }, calls),
    });
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/does not delete/i);
    expect(result.text).toMatch(/mx.example.net/);
    expect(result.text).toMatch(/replace-existing-auth/);
    expect(mutatingCalls(calls)).toEqual([]);
  });

  it("stops before routing when the Worker does not exist", async () => {
    const calls: string[] = [];
    const result = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({ createReturnsRecords: false, dnsAlreadyPresent: false, workerMissing: true }, calls),
    });
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/Worker/);
    expect(mutatingCalls(calls)).toEqual([]);
  });

  it("does not claim success when the catch-all stays on drop", async () => {
    const calls: string[] = [];
    const result = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({ createReturnsRecords: false, dnsAlreadyPresent: false, catchAllStaysDrop: true }, calls),
    });
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/drop/i);
    expect(result.text).toMatch(/not enabled/i);
    expect(calls.some((call) => call.startsWith("PUT ") && call.includes('"type":"drop"'))).toBe(false);
    expect(calls.some((call) => call.startsWith("POST /zones/") && call.includes("/email/routing/dns"))).toBe(false);
  });

  it("does not enable routing when the catch-all update fails", async () => {
    const calls: string[] = [];
    const result = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({ createReturnsRecords: false, dnsAlreadyPresent: false, catchAllPutFails: true }, calls),
    });
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/not enabled/i);
    expect(calls.some((call) => call.startsWith("PUT ") && call.includes("/rules/catch_all"))).toBe(true);
    expect(calls.some((call) => call.startsWith("POST /zones/") && call.includes("/email/routing/dns"))).toBe(false);
    expect(calls.some((call) => call.startsWith("DELETE "))).toBe(false);
  });

  it("updates a differing apex SPF before routing enable and fails when enable leaves two", async () => {
    const calls: string[] = [];
    const result = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      replaceExistingAuth: true,
      credential: TOKEN,
      fetchImpl: mockFetch({
        createReturnsRecords: false,
        dnsAlreadyPresent: false,
        existing: [{ id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", type: "TXT", name: "example.com", content: "v=spf1 include:_spf.google.com ~all", ttl: 1 }],
      }, calls),
    });
    expect(result.ok).toBe(true);
    const patchAt = calls.findIndex((call) => call.startsWith("PATCH ") && call.includes("/dns_records/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
    const routingAt = calls.findIndex((call) => call.startsWith("POST /zones/") && call.includes("/email/routing/dns"));
    expect(patchAt).toBeGreaterThanOrEqual(0);
    expect(routingAt).toBeGreaterThan(patchAt);
    expect(calls[patchAt]).toContain("v=spf1 include:_spf.mx.cloudflare.net ~all");
    expect(calls.some((call) => call.startsWith("DELETE "))).toBe(false);

    const duplicateCalls: string[] = [];
    const duplicate = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      replaceExistingAuth: true,
      credential: TOKEN,
      fetchImpl: mockFetch({
        createReturnsRecords: false,
        dnsAlreadyPresent: false,
        enableAddsDuplicateSpf: true,
        existing: [{ id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", type: "TXT", name: "example.com", content: "v=spf1 include:_spf.google.com ~all", ttl: 1 }],
      }, duplicateCalls),
    });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.text).toMatch(/more than one SPF/i);
    expect(duplicate.text).toMatch(/does not delete/i);
    expect(duplicateCalls.some((call) => call.startsWith("DELETE "))).toBe(false);
    expect(duplicateCalls.some((call) => call.startsWith(`POST /zones/${ZONE_ID}/email/sending/subdomains `))).toBe(false);
  });

  it("reads every page of sending subdomains and sending DNS", async () => {
    const present: string[] = [];
    const presentResult = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({ createReturnsRecords: false, dnsAlreadyPresent: true, alreadyOnboarded: true, subdomainOnSecondPage: true }, present),
    });
    expect(presentResult.ok).toBe(true);
    expect(present.some((call) => call.startsWith("GET ") && call.includes("/email/sending/subdomains?") && call.includes("page=2"))).toBe(true);
    expect(present.some((call) => call.startsWith(`POST /zones/${ZONE_ID}/email/sending/subdomains `))).toBe(false);

    const calls: string[] = [];
    const result = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({ createReturnsRecords: false, dnsAlreadyPresent: false, paginateDns: true }, calls),
    });
    expect(result.ok).toBe(true);
    expect(calls.some((call) => call.startsWith("GET ") && call.includes(`/email/sending/subdomains/${SUBDOMAIN_ID}/dns`) && call.includes("page=1"))).toBe(true);
    expect(calls.some((call) => call.startsWith("GET ") && call.includes(`/email/sending/subdomains/${SUBDOMAIN_ID}/dns`) && call.includes("page=2"))).toBe(true);
    expect(calls.filter((call) => call.startsWith("POST /zones/" + ZONE_ID + "/dns_records "))).toHaveLength(SENDING_RECORDS.length);
  });

  it("accepts a sending subdomain tag up to 32 characters and rejects a longer one", async () => {
    const calls: string[] = [];
    const result = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({ createReturnsRecords: false, dnsAlreadyPresent: false, subdomainTag: "not-hex" }, calls),
    });
    expect(result.ok).toBe(true);

    await expect(installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({ createReturnsRecords: true, dnsAlreadyPresent: false, subdomainTag: "a".repeat(33) }, []),
    })).rejects.toThrow(/sending subdomain id/);
    expect(calls.some((call) => call.includes("not-hex"))).toBe(true);
  });

  it("accepts a re-run when the zone stores the same DKIM key as quoted chunks", async () => {
    const calls: string[] = [];
    const result = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({ createReturnsRecords: false, dnsAlreadyPresent: true, alreadyOnboarded: true, chunkedDkim: true }, calls),
    });
    expect(result.ok).toBe(true);
    expect(result.text).toContain("Skip TXT cf-bounce._domainkey.example.com: already present");
    expect(calls.filter((call) => call.startsWith("POST /zones/" + ZONE_ID + "/dns_records "))).toHaveLength(0);
    expect(calls.some((call) => call.startsWith("DELETE "))).toBe(false);
  });

  it("uses the Worker name config:generate wrote, and fails when that name is absent", async () => {
    expect(workerNameFromWranglerConfig('{"name":"mail-example-com","vars":{"MAIL_DOMAIN":"example.com"}}')).toBe("mail-example-com");
    const calls: string[] = [];
    const result = await installEmailDns({
      mailDomain: "example.com",
      dryRun: true,
      credential: TOKEN,
      wranglerConfigText: '{"name":"mail-example-com"}\n',
      fetchImpl: mockFetch({ createReturnsRecords: false, dnsAlreadyPresent: false }, calls),
    });
    expect(result.text).toContain("Worker: mail-example-com");
    expect(calls.some((call) => call.includes("/workers/scripts/mail-example-com"))).toBe(true);
    await expect(installEmailDns({
      mailDomain: "example.com",
      dryRun: true,
      credential: TOKEN,
      wranglerConfigText: "",
      fetchImpl: mockFetch({ createReturnsRecords: false, dnsAlreadyPresent: false }, []),
    })).rejects.toThrow(/--worker-name/);
  });

  it("does not widen an existing catch-all without --set-catch-all, and reads the catch-all back after PUT", async () => {
    const calls: string[] = [];
    const blocked = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({
        createReturnsRecords: false,
        dnsAlreadyPresent: false,
        routingEnabled: true,
        explicitRules: [{ name: "research@example.com" }],
      }, calls),
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.text).toMatch(/intake/i);
    expect(blocked.text).toMatch(/--set-catch-all/);
    expect(blocked.text).toMatch(/every address/i);
    expect(calls.some((call) => call.startsWith("PUT ") && call.includes("/rules/catch_all"))).toBe(false);
    expect(mutatingCalls(calls)).toEqual([]);

    const allowed: string[] = [];
    const changed = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      setCatchAll: true,
      credential: TOKEN,
      fetchImpl: mockFetch({
        createReturnsRecords: false,
        dnsAlreadyPresent: true,
        routingEnabled: true,
        explicitRules: [{ name: "research@example.com" }],
      }, allowed),
    });
    expect(changed.ok).toBe(true);
    expect(changed.text).toMatch(/intake/i);
    const putAt = allowed.findIndex((call) => call.startsWith("PUT ") && call.includes("/rules/catch_all"));
    const readBackAt = allowed.findIndex((call, index) => index > putAt && call.startsWith("GET ") && call.includes("/rules/catch_all"));
    expect(putAt).toBeGreaterThanOrEqual(0);
    expect(readBackAt).toBeGreaterThan(putAt);

    const fresh: string[] = [];
    const freshResult = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({
        createReturnsRecords: true,
        dnsAlreadyPresent: false,
        explicitRules: [{ name: "research@example.com" }],
      }, fresh),
    });
    expect(freshResult.ok).toBe(true);
    expect(fresh.some((call) => call.startsWith("PUT ") && call.includes("/rules/catch_all"))).toBe(true);

    const readBack: string[] = [];
    const unverified = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({ createReturnsRecords: false, dnsAlreadyPresent: false, readBackStaysDrop: true }, readBack),
    });
    expect(unverified.ok).toBe(false);
    expect(unverified.text).toMatch(/not enabled/i);
    expect(readBack.some((call) => call.startsWith("POST /zones/") && call.includes("/email/routing/dns"))).toBe(false);
    const verifyPut = readBack.findIndex((call) => call.startsWith("PUT ") && call.includes("/rules/catch_all"));
    const verifyGet = readBack.findIndex((call, index) => index > verifyPut && call.startsWith("GET ") && call.includes("/rules/catch_all"));
    expect(verifyGet).toBeGreaterThan(verifyPut);
  });

  it("treats a rules-list catch-all as the catch-all, not as a custom rule", async () => {
    const halfFinished: string[] = [];
    const half = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({
        createReturnsRecords: false,
        dnsAlreadyPresent: true,
        routingEnabled: true,
        routingRules: [catchAll("drop", false)],
      }, halfFinished),
    });
    expect(half.ok).toBe(true);
    expect(half.text).not.toMatch(/unnamed rule/);
    expect(half.text).not.toMatch(/custom routing rule/);
    const halfPut = halfFinished.findIndex((call) => call.startsWith("PUT ") && call.includes("/rules/catch_all"));
    const halfGet = halfFinished.findIndex((call, index) => index > halfPut && call.startsWith("GET ") && call.includes("/rules/catch_all"));
    expect(halfPut).toBeGreaterThanOrEqual(0);
    expect(halfGet).toBeGreaterThan(halfPut);
    expect(halfFinished.some((call) => call.startsWith("POST /zones/") && call.includes("/email/routing/dns"))).toBe(false);

    const held: string[] = [];
    const custom = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({
        createReturnsRecords: false,
        dnsAlreadyPresent: false,
        routingEnabled: true,
        routingRules: [literalRule("itworks", "itworks"), literalRule("contact"), catchAll("drop", false)],
      }, held),
    });
    expect(custom.ok).toBe(false);
    expect(custom.text).toMatch(/itworks@example.com|itworks/);
    expect(custom.text).toContain("contact@example.com");
    expect(custom.text).not.toMatch(/unnamed rule/);
    expect(custom.text).toMatch(/--set-catch-all/);
    expect(custom.text).toMatch(/exits 1/);
    expect(held.some((call) => call.startsWith("PUT ") && call.includes("/rules/catch_all"))).toBe(false);
    expect(mutatingCalls(held)).toEqual([]);

    const dry: string[] = [];
    const preview = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: true,
      credential: TOKEN,
      fetchImpl: mockFetch({
        createReturnsRecords: false,
        dnsAlreadyPresent: false,
        routingEnabled: true,
        routingRules: [literalRule("itworks", "itworks"), literalRule("contact"), catchAll("drop", false)],
      }, dry),
    });
    expect(preview.ok).toBe(true);
    expect(preview.text).toMatch(/--set-catch-all/);
    expect(mutatingCalls(dry)).toEqual([]);

    const allowed: string[] = [];
    await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      setCatchAll: true,
      credential: TOKEN,
      fetchImpl: mockFetch({
        createReturnsRecords: false,
        dnsAlreadyPresent: true,
        routingEnabled: true,
        routingRules: [literalRule("itworks", "itworks"), literalRule("contact"), catchAll("drop", false)],
      }, allowed),
    });
    const putAt = allowed.findIndex((call) => call.startsWith("PUT ") && call.includes("/rules/catch_all"));
    const readBackAt = allowed.findIndex((call, index) => index > putAt && call.startsWith("GET ") && call.includes("/rules/catch_all"));
    expect(putAt).toBeGreaterThanOrEqual(0);
    expect(readBackAt).toBeGreaterThan(putAt);

    const forwarded: string[] = [];
    const forward = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({
        createReturnsRecords: false,
        dnsAlreadyPresent: false,
        routingEnabled: true,
        catchAllInitial: "forward",
        routingRules: [catchAll("forward")],
      }, forwarded),
    });
    expect(forward.ok).toBe(false);
    expect(forwarded.some((call) => call.startsWith("PUT "))).toBe(false);
    expect(mutatingCalls(forwarded)).toEqual([]);

    const other: string[] = [];
    const otherWorker = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({
        createReturnsRecords: false,
        dnsAlreadyPresent: false,
        routingEnabled: true,
        catchAllInitial: "other-worker",
        routingRules: [catchAll("worker", true, "other-worker")],
      }, other),
    });
    expect(otherWorker.ok).toBe(false);
    expect(other.some((call) => call.startsWith("PUT "))).toBe(false);
    expect(mutatingCalls(other)).toEqual([]);

    const freshCalls: string[] = [];
    const freshInstall = await installEmailDns({
      mailDomain: "example.com",
      workerName: "agentpostoffice",
      dryRun: false,
      credential: TOKEN,
      fetchImpl: mockFetch({
        createReturnsRecords: true,
        dnsAlreadyPresent: false,
        routingRules: [catchAll("drop", false)],
      }, freshCalls),
    });
    expect(freshInstall.ok).toBe(true);
    const freshPut = freshCalls.findIndex((call) => call.startsWith("PUT ") && call.includes("/rules/catch_all"));
    const freshGet = freshCalls.findIndex((call, index) => index > freshPut && call.startsWith("GET ") && call.includes("/rules/catch_all"));
    const freshEnable = freshCalls.findIndex((call) => call.startsWith("POST /zones/") && call.includes("/email/routing/dns"));
    expect(freshPut).toBeGreaterThanOrEqual(0);
    expect(freshGet).toBeGreaterThan(freshPut);
    expect(freshEnable).toBeGreaterThan(freshGet);
  });
});

function mutatingCalls(calls: string[]): string[] {
  return calls.filter((call) => {
    if (call.startsWith("POST ") && call.includes("/email/sending/subdomains/preview")) return false;
    return call.startsWith("POST ") || call.startsWith("PUT ") || call.startsWith("PATCH ") || call.startsWith("DELETE ");
  });
}

interface MockOptions {
  createReturnsRecords: boolean;
  dnsAlreadyPresent: boolean;
  alreadyOnboarded?: boolean;
  workerMissing?: boolean;
  catchAllStaysDrop?: boolean;
  catchAllPutFails?: boolean;
  existing?: DnsRecord[];
  enableAddsDuplicateSpf?: boolean;
  subdomainOnSecondPage?: boolean;
  paginateDns?: boolean;
  subdomainTag?: string;
  chunkedDkim?: boolean;
  routingEnabled?: boolean;
  explicitRules?: { name: string }[];
  routingRules?: Record<string, unknown>[];
  catchAllInitial?: "drop-disabled" | "forward" | "other-worker";
  readBackStaysDrop?: boolean;
}

function initialCatchAll(options: MockOptions): CatchAllRule & { id: string; name: string } {
  if (options.catchAllInitial === "forward") return catchAll("forward");
  if (options.catchAllInitial === "other-worker") return catchAll("worker", true, "other-worker");
  if (options.alreadyOnboarded) return catchAll("worker");
  return catchAll("drop", false);
}

function listedRoutingRules(options: MockOptions): Record<string, unknown>[] {
  if (options.routingRules) return options.routingRules;
  const custom = (options.explicitRules ?? []).map((rule) => literalRule(rule.name.split("@")[0] || "research", rule.name));
  return [...custom, initialCatchAll(options)];
}

function mockFetch(options: MockOptions, calls: string[]) {
  const zoneRecords = [...(options.existing ?? [])];
    if (options.dnsAlreadyPresent || options.alreadyOnboarded) {
      for (const record of [...ROUTING_RECORDS, ...SENDING_RECORDS]) {
        if (!zoneRecords.some((existing) => existing.type === record.type && existing.name === record.name && existing.content === record.content)) {
          zoneRecords.push({ ...record });
        }
      }
    }
    if (options.chunkedDkim) {
      for (const record of zoneRecords) {
        if (record.type === "TXT" && record.name.includes("_domainkey") && record.content === "v=DKIM1; p=aaaa") {
          record.content = '"v=DKIM1; p=aa" "aa"';
        }
      }
    }
  let catchAllReads = 0;
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = init?.method ?? "GET";
    const bodyText = typeof init?.body === "string" ? init.body : "";
    const path = url.pathname.replace(/^\/client\/v4/, "");
    calls.push(`${method} ${path}${url.search}${bodyText ? ` ${bodyText}` : ""}`);
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

    if (method === "GET" && path === "/zones") {
      return json(envelope([{ id: ZONE_ID, name: "example.com", account: { id: ACCOUNT_ID, name: "Example" } }]));
    }
    if (method === "GET" && path.startsWith(`/accounts/${ACCOUNT_ID}/workers/scripts/`)) {
      if (options.workerMissing) return json({ success: false, errors: [{ code: 10007, message: "Script not found" }], messages: [] }, 404);
      return json(envelope({}));
    }
    if (method === "GET" && path === `/zones/${ZONE_ID}/email/routing`) {
      const enabled = Boolean(options.alreadyOnboarded || options.routingEnabled);
      return json(envelope({ enabled, name: "example.com", status: enabled ? "ready" : "unconfigured" }));
    }
    if (method === "GET" && path === `/zones/${ZONE_ID}/email/routing/dns`) {
      return json(envelope(ROUTING_RECORDS));
    }
    if (method === "GET" && path === `/zones/${ZONE_ID}/email/routing/rules/catch_all`) {
      catchAllReads += 1;
      if ((options.readBackStaysDrop || options.catchAllStaysDrop) && catchAllReads > 1) return json(envelope(catchAll("drop")));
      if (catchAllReads > 1) return json(envelope(catchAll("worker")));
      return json(envelope(initialCatchAll(options)));
    }
    if (method === "GET" && path === `/zones/${ZONE_ID}/email/routing/rules`) {
      const page = Number(url.searchParams.get("page") ?? "1");
      const rules = listedRoutingRules(options);
      const slice = page === 1 ? rules : [];
      return json(envelope(slice, { count: slice.length, page, per_page: 100, total_count: rules.length, total_pages: 1 }));
    }
    if (method === "GET" && path === `/zones/${ZONE_ID}/dns_records`) {
      const page = Number(url.searchParams.get("page") ?? "1");
      const mid = Math.ceil(zoneRecords.length / 2);
      const slice = zoneRecords.length > 1 && !options.dnsAlreadyPresent ? (page === 1 ? zoneRecords.slice(0, mid) : zoneRecords.slice(mid)) : zoneRecords;
      const totalPages = zoneRecords.length > 1 && !options.dnsAlreadyPresent ? 2 : 1;
      if (page > totalPages) return json(envelope([], { count: 0, page, per_page: 100, total_count: zoneRecords.length, total_pages: totalPages }));
      return json(envelope(slice, { count: slice.length, page, per_page: 100, total_count: zoneRecords.length, total_pages: totalPages }));
    }
    if (method === "GET" && path === `/zones/${ZONE_ID}/email/sending/subdomains`) {
      const page = Number(url.searchParams.get("page") ?? "1");
      const row = { tag: options.subdomainTag ?? SUBDOMAIN_ID, name: "example.com", enabled: true };
      if (options.subdomainOnSecondPage) {
        const result = page === 2 && options.alreadyOnboarded ? [row] : [];
        return json(envelope(result, { count: result.length, page, per_page: 100, total_count: options.alreadyOnboarded ? 1 : 0, total_pages: 2 }));
      }
      const result = options.alreadyOnboarded ? [row] : [];
      return json(envelope(result, { count: result.length, page, per_page: 100, total_count: result.length, total_pages: 1 }));
    }
    if (method === "POST" && path === `/zones/${ZONE_ID}/email/sending/subdomains/preview`) {
      return json(envelope({ records: SENDING_RECORDS.map((record) => record.name.includes("_domainkey") ? { ...record, content: "v=DKIM1; p=preview" } : record), errors: [] }));
    }
    if (method === "POST" && path === `/zones/${ZONE_ID}/email/routing/dns`) {
      for (const record of ROUTING_RECORDS) {
        const duplicateSpf = options.enableAddsDuplicateSpf && record.type === "TXT" && record.content.startsWith("v=spf1");
        const already = zoneRecords.some((existing) => existing.type === record.type && existing.name === record.name && existing.content === record.content);
        if (duplicateSpf || !already) zoneRecords.push({ ...record, id: duplicateSpf ? "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" : record.id });
      }
      return json(envelope({ enabled: true, name: "example.com" }));
    }
    if (method === "PUT" && path === `/zones/${ZONE_ID}/email/routing/rules/catch_all`) {
      if (bodyText.includes('"type":"drop"')) return json({ success: false, errors: [{ code: 1, message: "drop rejected by test" }], messages: [] }, 400);
      if (options.catchAllPutFails) return json({ success: false, errors: [{ code: 2007, message: "catch-all update failed" }], messages: [] }, 400);
      if (options.catchAllStaysDrop) return json(envelope(catchAll("drop")));
      return json(envelope(catchAll("worker")));
    }
    if (method === "POST" && path === `/zones/${ZONE_ID}/email/sending/subdomains`) {
      const documented = { ...DOCUMENTED_CREATE_RESPONSE.result, tag: options.subdomainTag ?? SUBDOMAIN_ID };
      const result = options.createReturnsRecords
        ? { ...documented, records: SENDING_RECORDS.map((record) => record.name.includes("_domainkey") ? { ...record, content: "v=DKIM1; p=returned" } : record) }
        : documented;
      if (options.dnsAlreadyPresent) {
        for (const record of SENDING_RECORDS) zoneRecords.push(record);
      }
      return json({ ...DOCUMENTED_CREATE_RESPONSE, result });
    }
    if (method === "GET" && path === `/zones/${ZONE_ID}/email/sending/subdomains/${options.subdomainTag ?? SUBDOMAIN_ID}/dns`) {
      const records = options.dnsAlreadyPresent
        ? SENDING_RECORDS
        : SENDING_RECORDS.map((record) => record.name.includes("_domainkey") ? { ...record, content: "v=DKIM1; p=real" } : record);
      const page = Number(url.searchParams.get("page") ?? "1");
      if (options.paginateDns) {
        const mid = Math.ceil(records.length / 2);
        const slice = page === 1 ? records.slice(0, mid) : page === 2 ? records.slice(mid) : [];
        return json(envelope(slice, { count: slice.length, page, per_page: 100, total_count: records.length, total_pages: 2 }));
      }
      return json(envelope(records, { count: records.length, page, per_page: 100, total_count: records.length, total_pages: 1 }));
    }
    if (method === "POST" && path === `/zones/${ZONE_ID}/dns_records`) {
      const created = JSON.parse(bodyText) as DnsRecord;
      zoneRecords.push(created);
      return json(envelope({ id: "rec-new", ...created }));
    }
    if (method === "PATCH" && path.startsWith(`/zones/${ZONE_ID}/dns_records/`)) {
      const id = path.split("/").pop();
      const body = JSON.parse(bodyText) as DnsRecord;
      const index = zoneRecords.findIndex((record) => record.id === id);
      if (index >= 0) zoneRecords[index] = { ...zoneRecords[index], ...body, id };
      return json(envelope({ id, ...body }));
    }
    return json({ success: false, errors: [{ code: 1, message: `unexpected ${method} ${path}` }], messages: [] }, 500);
  };
}
