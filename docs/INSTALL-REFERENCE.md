# Agent Post Office installation reference

This workflow is resumable and intentionally separates application resources from live mail routing. Do not change MX or activate the catch-all until the Worker is deployed, a token exists, and at least one intended mailbox has been created.

## Fastest path: ask your agent

1. Put the mail domain on Cloudflare and enable [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) (minimum $5 USD/month).
2. Run `npx wrangler login`.
3. Give your coding agent this prompt:

   > Install Agent Post Office from `https://github.com/Agent-Post-Office/agentpostoffice-cloudflare` for `<your-domain>`. Create mailboxes `<your-mailboxes>`. Follow the repository's `agentpostoffice-setup` skill, use my existing Wrangler login, show me proposed changes, and ask before deployment, DNS/MX changes, Email Routing activation, Email Sending onboarding, or sending real mail. Do not ask me to paste API tokens into chat.

The agent runs the checks, provisions or reuses resources, deploys the Worker, creates the selected mailboxes, and guides the live mail cutover. The remaining sections are the detailed reference and manual fallback.

## 1. Prerequisites

- Node.js 20+ and npm.
- A Cloudflare account containing the selected DNS zone.
- Workers Paid for arbitrary-recipient Email Sending.
- A full operator-selected `MAIL_DOMAIN`. The mail domain is the zone name, for example `example.com`.
- A disposable domain or subdomain for the first Phase 0 run.

Use an existing Wrangler OAuth login or a suitable scoped API token. If a custom token is needed, create a least-privilege Cloudflare API token yourself. Do not paste it into source files, Wrangler variables, issue trackers, or Phase 0 evidence. The exact permission set must be proven against the current Cloudflare API during Phase 0; do not broaden permissions merely to bypass a failure.

## Choose a Cloudflare setup path

Both paths use the shared application setup in sections 2-6. Email DNS setup defaults to Path B. Path A remains the dashboard fallback.

- **Path B - email DNS installer (default):** `npm run dns:install` sets the catch-all Worker rule before enabling Email Routing, onboards Email Sending, and creates missing sending DNS records. `--dry-run` prints the plan and does not write. When Email Routing is already enabled, `--set-catch-all` is required to replace a catch-all that is not already this Worker if custom routing rules exist, or if that catch-all is a forward or a different Worker. A catch-all row in `GET /zones/{zone_id}/email/routing/rules` (matcher `all`) is not a custom rule. A drop or disabled drop catch-all with no custom rules does not need the flag. Without the flag, apply exits 1 and does not change the catch-all; `--dry-run` prints the intake change and writes nothing.
- **Path A - manual dashboard:** the operator performs Email Service onboarding in the Cloudflare dashboard.

Do not hand-enter generated DKIM records. The installer publishes the records Cloudflare's API returns. It does not delete DNS records.

### Path B credential

Interactive Wrangler OAuth is the simplest option:

```bash
npx wrangler login
npx wrangler whoami
```

For a custom token, create one in Cloudflare under **My Profile > API Tokens > Create Custom Token**, restrict it to the intended account and zone, and provide it to Wrangler outside the repository:

```bash
export CLOUDFLARE_API_TOKEN='<token>'
npx wrangler whoami
```

The bootstrap workflow (`config:generate` and deploy) needs these Cloudflare permissions:

| Scope | Permission | Used for |
| --- | --- | --- |
| Account | Workers Scripts: Edit | Deploy the Worker and bindings. |
| Account | D1: Edit | Create/reuse D1 and apply migrations. |
| Account | Workers R2 Storage: Edit | Create/reuse the private mail bucket. |
| Account | Queues: Edit | Create/reuse the parse queue and DLQ. |
| Zone | Zone: Read | Resolve and verify the selected zone. |

`npm run dns:install` needs a smaller set. A token that does both jobs needs the union. The API group names below are the ones the current Cloudflare API schema and the [create-subdomain reference](https://developers.cloudflare.com/api/resources/email_sending/subresources/subdomains/methods/create/) accept.

| Scope | Permission | API group | Used for |
| --- | --- | --- | --- |
| Account | Workers Scripts: Read | Workers Scripts Read | Confirm the Worker exists before routing mail to it. Workers Scripts Edit also satisfies this check. |
| Account | Email Sending: Edit | Email Sending Write | Create the sending subdomain. `GET …/dns` also accepts Email Sending Read. |
| Zone | Zone: Read | Zone Read | Resolve the zone. |
| Zone | Zone Settings: Edit | Zone Settings Write | Enable Email Routing and let Cloudflare add and lock its managed MX/SPF records. |
| Zone | Email Routing Rules: Edit | Email Routing Rules Write | Point the catch-all rule at the deployed Worker. |
| Zone | DNS: Read | DNS Read | List records so re-runs skip exact matches. |
| Zone | DNS: Edit | DNS Write | Create sending DNS records that the subdomain call did not already write. |

`DNS: Edit` is required for Path B because the documented create-subdomain call does not return DNS records, and missing bounce, SPF, DKIM, and DMARC records are then created with the DNS records API. The installer never deletes records. `Email Routing Addresses: Edit` is not needed when mail routes only to the Worker. `Workers Routes: Edit` is not needed for the default `workers.dev` URL; add it only if the deployment uses a custom Worker route.

Cloudflare Email Sending is beta, and its custom-token permission has not been independently proven by this repository's Phase 0 run. If a narrowly scoped token fails, record the exact operation and required permission before changing the token. Never replace this with a global API key.

## 2. Verify the repository

```bash
npm install
npm test
npm run check
npm run build
npx wrangler whoami
```

Stop if any local gate fails.

## 3. Provision application storage and queues

```bash
npm run config:generate -- --mail-domain example.com
```

The command inspects and reuses matching D1, R2, Queue, and DLQ resources. It backs up an existing local Wrangler configuration before rewriting it, then applies remote D1 migrations. The generated `packages/worker/wrangler.jsonc` contains identifiers but no secret and is ignored by Git.

Review the generated binding names and domain before continuing.

## 4. Prepare outbound sending

Do not activate Email Sending yet. Confirm that the account has Workers Paid, then continue through Path B after the Worker and intended mailboxes exist. `npm run dns:install -- --dry-run` displays the records before any write. Workers Paid arbitrary-recipient sending and real SPF, DKIM, and DMARC passage are mandatory proof gates, not assumptions.

The Worker binding is named `EMAIL`. It is unrestricted by destination because agents send transactional mail to arbitrary recipients; application code restricts `From` to active D1 inboxes on `MAIL_DOMAIN`.

## 5. Deploy, migrate, and create an application token

```bash
npm run deploy
npm --workspace @agentpostoffice/worker run migrate:remote
```

There is no application token-management script, API, CLI, or MCP tool. The setup agent administers `api_keys` directly with Wrangler after generating the credential locally. The raw token must remain in a non-exported shell variable, must never be printed, and must never appear in a Wrangler command or SQL statement. Disable shell tracing before starting:

```bash
set +x
APO_TOKEN="$(node --input-type=module -e '
  import { randomBytes } from "node:crypto";
  const keyId = randomBytes(8).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  process.stdout.write(`apo_${keyId}_${secret}`);
')"
APO_KEY_ID="${APO_TOKEN#apo_}"
APO_KEY_ID="${APO_KEY_ID%%_*}"
APO_DIGEST="$(
  printf '%s' "$APO_TOKEN" |
  node --input-type=module -e '
    import { createHash } from "node:crypto";
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    process.stdout.write(createHash("sha256").update(Buffer.concat(chunks)).digest("hex"));
  '
)"
APO_CREATED_AT="$(node -e 'process.stdout.write(new Date().toISOString())')"
APO_SCOPES='["messages:read","messages:update","messages:reply","messages:send","messages:delete","inboxes:manage"]'

npx wrangler d1 execute agentpostoffice --remote \
  --config packages/worker/wrangler.jsonc \
  --command "INSERT INTO api_keys (key_id, digest_sha256, label, scopes_json, expires_at, created_at, revoked_at) VALUES ('$APO_KEY_ID', '$APO_DIGEST', 'default', '$APO_SCOPES', NULL, '$APO_CREATED_AT', NULL);"

printf '%s\n' "$APO_TOKEN" |
  node packages/cli/dist/index.js config set \
    --url https://agentpostoffice.example.workers.dev \
    --token-stdin
unset APO_TOKEN APO_KEY_ID APO_DIGEST APO_CREATED_AT APO_SCOPES
node packages/cli/dist/index.js status
```

Only the digest and metadata cross the Wrangler/D1 boundary. The raw token moves through stdin directly into the operating-system credential store. Do not enable `set -x`, echo the shell variables, paste their values into chat, or retain them in evidence.

List token metadata directly through Wrangler:

```bash
npx wrangler d1 execute agentpostoffice --remote \
  --config packages/worker/wrangler.jsonc \
  --command "SELECT key_id, label, scopes_json, expires_at, created_at, revoked_at FROM api_keys ORDER BY created_at DESC;"
```

To revoke, validate the public key ID locally before placing it in the SQL command:

```bash
APO_REVOKE_KEY_ID='<16-character-lowercase-hex-key-id>'
if [[ "$APO_REVOKE_KEY_ID" =~ ^[a-f0-9]{16}$ ]]; then
  npx wrangler d1 execute agentpostoffice --remote \
    --config packages/worker/wrangler.jsonc \
    --command "UPDATE api_keys SET revoked_at = datetime('now') WHERE key_id = '$APO_REVOKE_KEY_ID' AND revoked_at IS NULL;"
else
  echo 'Invalid key ID; no D1 command was run' >&2
fi
unset APO_REVOKE_KEY_ID
```

## 6. Create mailboxes before routing mail

```bash
node packages/cli/dist/index.js inboxes create research --display-name "Research Agent"
node packages/cli/dist/index.js inboxes list
```

Create every address that must survive a provider/MX migration. Unknown and disabled addresses are rejected; they do not auto-create or fall back.

## 7. Activate Cloudflare Email Service

### Custom-domain migration checklist

Changing authoritative nameservers moves DNS hosting; it does not automatically migrate mail delivery. Imported records can retain the previous provider's MX and SPF authorization. For example, Namecheap forwarding MX hosts such as `eforward1.registrar-servers.com` and an SPF `include:spf.efwd.registrar-servers.com` can remain after a nameserver change. If obsolete MX still directs replies to that provider, it may permanently reject them with `554 5.7.1 Relay access denied`, while APO outbound mail succeeds with passing authentication.

Before an approved cutover:

1. Inventory and export existing DNS for rollback. Identify every current mailbox, forwarding address, alias, application sender, and other mail consumer on the selected domain. Confirm which must remain with the existing provider; use a dedicated mail subdomain if necessary.
2. Confirm the exact `MAIL_DOMAIN` in the deployed configuration and the intended Worker/account. The current architecture serves one custom mail domain per deployment. A custom HTTP hostname or working website/SSL does not configure the mail domain. Create and confirm every intended APO inbox is active before routing mail.
3. Review the DNS records generated for that exact domain by Cloudflare's dashboard or supported API, including MX priorities, SPF, and DKIM. Do not copy fixed values from another installation. Separately review Email Sending's bounce-domain and authentication records.
4. With operator approval, replace only obsolete provider MX and SPF authorization during the mail cutover. Preserve unrelated website records and verification TXT, plus needed DKIM selectors and existing DMARC policy/reporting. If other senders still need SPF, reconcile their authorization with Cloudflare's requirements into one SPF TXT record per hostname; never add a second root `v=spf1` record. Do not remove a provider's records merely because DNS hosting changed.
5. Activate Email Routing and verify the enabled catch-all uses **Send to a Worker** with the intended deployment. Inspect any exact-recipient rules too: a matching rule can bypass the catch-all. Confirm public authoritative MX matches Cloudflare's generated inbound records, and check again through a public resolver after propagation. Keep the export available for rollback if activation fails.

Follow Cloudflare's current [routing setup](https://developers.cloudflare.com/email-service/get-started/route-emails/) for generated DNS and Worker rules. APO's [inbound handler](../packages/worker/src/inbound.ts) checks the envelope domain and active D1 inbox: the catch-all does not create inboxes or accept unknown/disabled recipients.

APO inboxes are application records accessed through REST, CLI, or MCP, not conventional IMAP mailboxes or a webmail login. Creating an inbox via the CLI/API does not create Cloudflare DNS or Email Routing rules.

### Path A - manual dashboard

#### Email Sending

1. In Cloudflare, go to **Compute > Email Service > Email Sending**.
2. Select **Onboard Domain** and choose the exact `MAIL_DOMAIN`.
3. Review the proposed bounce MX, SPF, DKIM, and DMARC records. Resolve any existing-record conflict before continuing.
4. Select **Done**, then wait for the domain status to become ready.

#### Email Routing

1. Go to **Compute > Email Service > Email Routing** and select **Onboard Domain**.
2. Choose the exact `MAIL_DOMAIN` and review the proposed inbound MX, SPF, and DKIM records.
3. Confirm which existing MX records will be replaced. This is a provider cutover for all inbound mail on that domain.
4. Select **Done**.
5. Open **Routing Rules**, choose **Send to a Worker** for **Catch-all**, select the matching deployed APO Worker, **save** the rule, and **enable** it. Reopen the rule to confirm that it is saved and enabled.

One enabled catch-all routes all active APO inboxes, including inboxes created later; no separate Cloudflare rule per mailbox is needed. Remove or correct exact-recipient overrides that route intended APO addresses elsewhere.

The Cloudflare catch-all is transport into Agent Post Office, not an application-level accept-all policy. The Worker rejects recipients that do not match an active D1 mailbox.

### Path B - email DNS installer

This is the default. Give an agent the repository path, the exact `MAIL_DOMAIN`, intended mailbox local parts, and this contract:

> Use `docs/INSTALL.md` and the repo-local `agentpostoffice-setup` skill. Run the local gates, reuse matching resources, run `npm run dns:install -- --mail-domain example.com --dry-run`, show that plan, and stop for my explicit approval before the apply command or any real mail. Never print or persist credentials or message content. Do not delete DNS records.

After the Worker is deployed and at least one inbox exists:

```bash
export MAIL_DOMAIN='example.com'
npm run dns:install -- --mail-domain "$MAIL_DOMAIN" --dry-run
npm run dns:install -- --mail-domain "$MAIL_DOMAIN"
```

The apply command prints the plan before it writes. The catch-all is set before Email Routing is enabled. It then:

1. Puts an enabled catch-all whose only action is `worker` and whose value is the Worker name, then confirms it with `GET /zones/{zone_id}/email/routing/rules/catch_all`. The PUT response is not treated as proof. The name comes from `--worker-name`, or from the `name` field `config:generate` wrote in `packages/worker/wrangler.jsonc`. That command writes `--worker-name` when you pass it, and `agentpostoffice` when you do not. It does not derive a name from the mail domain. Wrangler 4.110.0 still rejects `worker` actions in its own CLI validation. This installer calls the Email Routing API directly and never substitutes `drop` or a forward. If the update fails, or the GET read-back is not that Worker, the command stops and does not enable Email Routing. On a zone where Email Routing is already enabled, custom routing rules, a forward catch-all, or a catch-all aimed at a different Worker are an intake change. The rules list also returns the catch-all, with matcher `all`; that row is not a custom rule. A name-less custom rule is shown by its literal `to` value. The plan says when the change would accept every address, or replace a forward or different Worker. Apply does not make that change unless you pass `--set-catch-all`; without the flag it exits 1 and leaves the catch-all in place. `--dry-run` prints the same line and writes nothing. A fresh zone, where Email Routing is not yet enabled, still sets the catch-all without that flag. So does a zone that already enabled routing and has only a drop or disabled drop catch-all and no custom rules. The [update catch-all operation](https://developers.cloudflare.com/api/resources/email_routing/subresources/rules/subresources/catch_alls/methods/update/) does not document a requirement that Email Routing already be enabled. Its documented errors are an unverified forward destination (400) and an invalid forward value (422). A live zone still has to show that this PUT is accepted while routing is disabled.
2. Enables Email Routing with `POST /zones/{zone_id}/email/routing/dns` when the zone is not already enabled. That Cloudflare call adds and locks MX and SPF. The installer itself does not delete existing MX records. If a non-Cloudflare apex MX is still present, the command stops before enable and tells you to remove that MX yourself. `--replace-existing-auth` updates one differing apex SPF record in place before this call. If the enable call leaves more than one apex SPF record, the command fails and does not delete either record.
3. Creates the sending subdomain with `POST /zones/{zone_id}/email/sending/subdomains` when it is missing or disabled. The [documented response](https://developers.cloudflare.com/api/resources/email_sending/subresources/subdomains/methods/create/) is a subdomain object (`enabled`, `name`, `tag`, `dkim_selector`, `return_path_domain`, and related fields) and does not include DNS records. The read-only preview, `POST /zones/{zone_id}/email/sending/subdomains/preview`, is what `--dry-run` uses to show the records that would be created.
4. If the create response includes `result.records` or `result.dns_records`, those are the candidate records. Otherwise the installer calls `GET /zones/{zone_id}/email/sending/subdomains/{id}/dns`, which returns the expected records. Either way, each candidate is compared with the zone. Exact matches are skipped. Missing bounce MX, SPF, DKIM, and DMARC records are created with `POST /zones/{zone_id}/dns_records`. DMARC is created only when that name has no TXT record. A different existing SPF or DMARC record is kept unless `--replace-existing-auth` is set, in which case the installer updates that record in place. A different TXT record already published at the DKIM name is left in place and reported. Nothing is deleted.

Pass `--replace-existing-auth` only when the apex SPF should become Cloudflare's routing SPF, or when the sending SPF or DMARC content should replace the current TXT record. The flag updates that record in place. Re-run the same command after a partial failure; completed steps are skipped. A failed catch-all update is not a partial routing enable: Email Routing stays disabled.

Cloudflare also documents `POST /zones/{zone_id}/email/sending/subdomains/{id}/dns` ("Fix sending subdomain DNS records"), which creates missing records and re-applies the Email Routing lock, and returns 409 when foreign MX or multiple SPF, DMARC, or DKIM records need manual cleanup. Path B does not call that fix endpoint. Keeping an existing SPF or DMARC record would make fix fail, and the DNS records API is what publishes records the create call only returned. A live zone still has to show whether records created through the DNS API are accepted while unlocked, or whether that fix call is required after a clean zone with no conflicting SPF or DMARC. Do not treat local tests as that proof.

The final step checks that the catch-all is the enabled Worker rule and that the sending records are present, then prints the two-way CLI commands from [INSTALL.md](./INSTALL.md#manual-steps-that-remain). It does not send mail. A catch-all that remains `drop` fails the command.

### Verify either path

Check Email Sending and Routing status, confirm public DNS, and send only operator-approved disposable test messages. A dedicated mail subdomain is safest when the apex already receives mail elsewhere; using the apex intentionally replaces its existing inbound provider.

Before calling the addresses ready to use, verify all of the following with operator-approved non-sensitive messages:

- Email Routing is active for the exact `MAIL_DOMAIN`, public MX is correct, and the effective recipient rule targets the intended Worker.
- Send from an external address to an active APO inbox, then confirm the actual inbound message is visible through APO polling and can be acknowledged. Check routing activity and any sender bounce if it is missing.
- Send/reply from APO to the external address and confirm actual receipt there, including spam folders and SPF/DKIM/DMARC authentication headers. An API `accepted` outcome only confirms send acceptance. Even delivered outbound mail with passing headers does not establish inbound readiness.
- With approval, test an unknown or disabled recipient and confirm rejection as implemented; catch-all routing must not imply acceptance of every local part.

If a sender received a permanent `550`/`554` bounce, ask them to resend **after** routing is fixed and a fresh inbound test succeeds. Do not promise automatic delivery of the bounced message; distinguish it from a temporary failure still queued by the sender. Cloudflare documents the distinction in its [email lifecycle](https://developers.cloudflare.com/email-service/concepts/email-lifecycle/).

| Symptom | Check and next action |
| --- | --- |
| Website/SSL works, inboxes exist, or `/health` succeeds; inbound mail is missing | These check DNS/HTTP/application state, not SMTP receipt. Check MX, Routing activation, effective recipient rule, and actual APO receipt. |
| Old-provider `550`/`554`, including `5.7.1 Relay access denied` | Inspect authoritative MX for stale imported provider records. Review the approved cutover; do not blindly delete all TXT. Prove inbound receipt after correction, then request resend. |
| Cloudflare receives mail but APO has no message | Inspect routing activity, exact-recipient overrides, Worker target, `MAIL_DOMAIN`, active inbox, and Worker errors. |
| Outbound request is `accepted`, but no external receipt | Check destination spam, bounce/delivery status, and authentication headers; acceptance is not delivery. |

These are address usability checks, not completion of the full preview proof matrix. After activation, run every gate in [PHASE-0.md](./PHASE-0.md). Setup is incomplete until a real inbound message is visible through polling, explicitly acknowledged, and successfully replied to with correct threading.

## Sending and replying through the API

Use public `GET /` and `GET /openapi.json` to discover the API. The hosted JSON is generated from `packages/openapi/spec/openapi.yaml`; it is not a second editable specification. Public discovery exposes generic documentation only.

For both operations, use `Authorization: Bearer <domain-specific-key>` and a fresh `Idempotency-Key` (8–200 visible ASCII characters) with `Content-Type: application/json`:

```http
POST /v1/messages

{"inbox_id":"<active-inbox-id>","to":"recipient@example.com","subject":"Example","text":"Message body"}
```

This requires `messages:send`; the sender comes from the active inbox in this deployment's domain, rather than an arbitrary `from` field.

```http
POST /v1/messages/<inbound-message-id>/reply

{"text":"Reply body"}
```

This requires `messages:reply`. The inbound message must be parsed and ready. APO selects its inbox, uses its Reply-To or envelope sender, prefixes the subject as needed, and preserves In-Reply-To/References. Review the resolved recipient before authorizing a reply. Either body may supply `html` instead of `text`.

Verify three separate gates before sending: **valid key**, **sufficient operation scopes**, and **an approved POST-capable tool path**. Authenticated reads establish only the first gate. `401 unauthorized` means missing, invalid, expired, or revoked credentials; `403 insufficient_scope` means the valid key lacks the operation's scope. Inspect only nonsecret key metadata to diagnose scopes. Do not broaden access without identifying the actual key and required operation.

A vault-fill-only browser credential cannot automatically be used in a shell or an in-page write request. Use a permitted credential transport and POST tool; this API discovery change supplies no browser compose form. Keep per-domain credentials separate, never in URLs, logs, source, or browser storage.

An actual test email requires explicit operator approval. Reusing an idempotency key with changed content returns a conflict; after an attempt starts, that key does not send again. Do not automatically retry failed or uncertain sends with a new key. `accepted` confirms Cloudflare acceptance, not delivery; verify actual receipt separately.

### Python urllib returns HTTP 403

Cloudflare's Browser Integrity Check on `*.workers.dev` blocks Python's default `urllib` User-Agent (`Python-urllib/3.x`). The edge returns HTTP 403 with body `error code: 1010` and `server: cloudflare` before the Worker runs, including on `/health` and `/mcp`. That body is not the API's `403 insufficient_scope`. A Worker change does not clear it.

Set a descriptive User-Agent, or use `requests` or `httpx`:

```python
import urllib.request

request = urllib.request.Request(
    "https://agentpostoffice.example.workers.dev/v1/messages",
    headers={'User-Agent': 'my-agent/1.0', 'Authorization': 'Bearer <key>'},
)
urllib.request.urlopen(request)
```

Self-hosters on a custom domain can instead add a Cloudflare configuration rule that turns Browser Integrity Check off for the APO paths only. The tradeoff is that those paths then skip that check for every client. On `*.workers.dev` the zone setting is Cloudflare's.

## 8. Configure MCP

### Remote HTTP

`POST /mcp` is part of the Worker deployed above. No second service is required. Point a client at `https://<your-worker>/mcp` with `Authorization: Bearer apo_<key_id>_<secret>`. The header is the only credential. Add `messages:update`, `messages:reply`, or `messages:send` to `APO_SCOPES` only when that client needs them. The [README Remote MCP section](../README.md#remote-mcp) lists every tool, the required `Accept` header, and the body and output limits.

Python `urllib` clients that receive HTTP 403 with body `error code: 1010` are blocked by Cloudflare's Browser Integrity Check on `*.workers.dev` before the Worker runs. Set a descriptive User-Agent such as `my-agent/1.0`, or use `requests` or `httpx`. See [Python urllib returns HTTP 403](#python-urllib-returns-http-403).

#### Create a remote MCP key

This script uses the same local generate, digest, and D1 insert steps as section 5. The label is `mcp-remote`. `APO_SCOPES` defaults to `["messages:read"]`. Export a different JSON array first when this client needs more scopes. It does not call `config set`. It writes the raw token to a new file and does not print it. `umask 077` makes that file mode `0600`. It refuses to replace an existing file or symlink.

Running `node packages/cli/dist/index.js config set --url https://<your-worker> --token-stdin` with this key replaces the CLI token. That command writes the one operating-system keyring entry for service `agentpostoffice`, account `default`.

The section 5 revoke snippet expects the 16-character lowercase hex key id that `randomBytes(8).toString("hex")` generates here. Take that id from the `mcp-remote` row of the metadata query above. The revoke check is `^[a-f0-9]{16}$`.

```bash
set +x
APO_SAVED_UMASK="$(umask)"
umask 077
APO_MCP_TOKEN_FILE="${APO_MCP_TOKEN_FILE:-$HOME/.config/agentpostoffice/mcp-remote-token}"
if [[ -e "$APO_MCP_TOKEN_FILE" || -L "$APO_MCP_TOKEN_FILE" ]]; then
  echo 'Refusing to overwrite an existing remote MCP token file' >&2
else
  APO_TOKEN="$(node --input-type=module -e '
    import { randomBytes } from "node:crypto";
    const keyId = randomBytes(8).toString("hex");
    const secret = randomBytes(32).toString("base64url");
    process.stdout.write(`apo_${keyId}_${secret}`);
  ')"
  APO_KEY_ID="${APO_TOKEN#apo_}"
  APO_KEY_ID="${APO_KEY_ID%%_*}"
  APO_DIGEST="$(
    printf '%s' "$APO_TOKEN" |
    node --input-type=module -e '
      import { createHash } from "node:crypto";
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      process.stdout.write(createHash("sha256").update(Buffer.concat(chunks)).digest("hex"));
    '
  )"
  APO_CREATED_AT="$(node -e 'process.stdout.write(new Date().toISOString())')"
  if [[ -z "${APO_SCOPES:-}" ]]; then
    APO_SCOPES='["messages:read"]'
  fi

  if npx wrangler d1 execute agentpostoffice --remote \
    --config packages/worker/wrangler.jsonc \
    --command "INSERT INTO api_keys (key_id, digest_sha256, label, scopes_json, expires_at, created_at, revoked_at) VALUES ('$APO_KEY_ID', '$APO_DIGEST', 'mcp-remote', '$APO_SCOPES', NULL, '$APO_CREATED_AT', NULL);"; then
    mkdir -p -- "$(dirname -- "$APO_MCP_TOKEN_FILE")"
    if (set -o noclobber; printf '%s' "$APO_TOKEN" > "$APO_MCP_TOKEN_FILE"); then
      unset APO_TOKEN APO_KEY_ID APO_DIGEST APO_CREATED_AT APO_SCOPES
    else
      echo 'Could not create a new remote MCP token file. APO_TOKEN is still set in this shell. Do not print it.' >&2
    fi
  else
    echo 'D1 insert failed; no token file written' >&2
    unset APO_TOKEN APO_KEY_ID APO_DIGEST APO_CREATED_AT APO_SCOPES
  fi
fi
umask "$APO_SAVED_UMASK"
unset APO_SAVED_UMASK
```

The default path is `$HOME/.config/agentpostoffice/mcp-remote-token`. Set `APO_MCP_TOKEN_FILE` to choose another new path. Delete the file after the client has the header value.

### Local stdio

A process on the same machine can still use the stdio server. It adds `save_raw_message` and `save_attachment`, which `POST /mcp` does not expose. Provide credentials through the process environment:

```json
{
  "command": "node",
  "args": ["/absolute/path/to/agentpostoffice/packages/mcp/dist/index.js"],
  "env": {
    "AGENTPOSTOFFICE_URL": "https://<your-worker>",
    "AGENTPOSTOFFICE_TOKEN": "apo_<key_id>_<secret>",
    "AGENTPOSTOFFICE_DOWNLOAD_DIR": "/absolute/path/to/a/dedicated/download-directory"
  }
}
```

Use a narrower token when the MCP client does not need mailbox management or deletion. The download directory defaults to `~/Downloads/agentpostoffice`. MCP save tools require explicit confirmation, accept only a filename (not an absolute or nested path), and refuse to overwrite an existing file or symlink.

## Existing Sieve autoresponders

The optional bounded Sieve profile uses `sieve:read` for listing, validation and dry runs, and `sieve:manage` for storing, activating and disabling revisions. It has a separate Automation Queue and DLQ. Installing or upgrading the runtime does not activate a script; activation requires explicit operator approval. See the [README workflow](../README.md#sieve-autoresponders) and [upgrade guide](./UPGRADING.md). Preserve any existing active revision when upgrading.
