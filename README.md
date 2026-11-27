# Agent Post Office

[![CI](https://github.com/Agent-Post-Office/agentpostoffice-cloudflare/actions/workflows/ci.yml/badge.svg)](https://github.com/Agent-Post-Office/agentpostoffice-cloudflare/actions/workflows/ci.yml)

## Get it running with your agent

1. Put your domain on Cloudflare and enable [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) (minimum $5 USD/month).
2. Sign in from your terminal:

   ```bash
   npx wrangler login
   ```

3. Give your favorite coding agent this prompt:

   > Install Agent Post Office from `https://github.com/Agent-Post-Office/agentpostoffice-cloudflare` for `<your-domain>`. Create mailboxes `<your-mailboxes>`. Follow the repository's `agentpostoffice-setup` skill, use my existing Wrangler login, show me proposed changes, and ask before deployment, DNS/MX changes, Email Routing activation, or Email Sending onboarding. After the setup and live delivery checks pass, you are authorized to send exactly one non-sensitive installation-verification email from an active mailbox to `itworks@agentpostoffice.com`. Report the result without copying addresses or message content into evidence. This check may be counted once as an approximate verified installation; it does not subscribe me to future email. Ask before sending any other real mail. Do not ask me to paste API tokens into chat.

**Mail readiness:** Moving nameservers to Cloudflare does not migrate mail delivery. Imported MX can still route mail to the previous provider, and SPF can retain obsolete authorization even while the website works and outbound mail passes SPF/DKIM/DMARC. A healthy Worker and active APO inboxes do not prove incoming mail works. Follow the [custom-domain migration checklist](./docs/INSTALL-REFERENCE.md#custom-domain-migration-checklist) and verify receipt in both directions before asking others to use the addresses.

That is the normal installation path. The rest of this README explains what the agent does and provides a manual fallback.

The final verification message proves that the new installation can send to an arbitrary external recipient. Repeated messages from the same sender do not represent additional installations. The public count is approximate and must be described as **verified installations**, not total users or guaranteed active deployments.

### How it works

![Agent Post Office architecture: inbound mail enters Cloudflare Email Routing, one Worker uses D1, R2, and Queues, agents connect through REST, CLI, or MCP, and outbound mail leaves through Email Sending](./docs/assets/how-it-works.webp)

> **Developer preview:** The live receive, send, reply, authentication, and safe-download happy paths have been exercised, but the full failure-injection and deliverability matrix in [Phase 0](./docs/PHASE-0.md) is still in progress. Do not use this preview as the only copy of business-critical mail.

Agent Post Office is an open-source, self-hosted email service for agents. It runs inside the operator's Cloudflare account, receives mail for one custom domain, exposes a pull-based REST API, and sends transactional mail and replies.

The Phase 1 implementation is test-covered, and a live deployment has proved the active-recipient receive, parse, poll, and acknowledge happy path. The remaining mandatory Cloudflare Phase 0 gates are not complete, so the project should not yet be treated as production-ready. See [the architecture plan](./AGENTPOSTOFFICE-PLAN.md), [installation guide](./docs/INSTALL.md), and [live proof checklist](./docs/PHASE-0.md).

## Monorepo

| Package | Purpose |
| --- | --- |
| `@agentpostoffice/worker` | Email Worker, REST API, D1 schema, R2 persistence, Queue parsing/deletion, Email Sending. |
| `@agentpostoffice/client` | Typed REST client used by the CLI and MCP server. |
| `@agentpostoffice/cli` | Credential-aware mailbox/message/send/reply CLI. |
| `@agentpostoffice/mcp` | Shared MCP tool catalog and the local stdio server. The Worker also serves those tools at `POST /mcp`. |
| `@agentpostoffice/openapi` | OpenAPI 3.1 contract. |

## What is implemented

- Catch-all Email Worker logic that validates the SMTP envelope recipient against active D1 inboxes.
- A 10 MiB application limit, byte-exact raw MIME persistence to private R2, D1 ingestion state, and ID-only Queue tasks.
- Idempotent `postal-mime` Queue parsing, 8 KiB UTF-8 excerpts, private complete bodies, attachment checksums, and DLQ-to-`parse_failed` handling.
- Scoped SHA-256 bearer-token authentication with constant-time digest comparison.
- Inbox CRUD; domain-wide keyset polling; message get/acknowledge/raw/attachment/delete; explicit-ID bulk deletion.
- Transactional send and reply with required idempotency keys and `accepted`, `failed`, or `unknown` outcomes.
- Automatic plain-text replies for new inbound messages through an opt-in, bounded Sieve profile and separate Automation Queue.
- Inbound spam scoring with `@agent-post-office/spam-filter` 0.1.1 (Apache-2.0) inside this self-hosted Worker. Parsing stores a verdict, score, and reasons. Default mode `tag` adds a `spam` label, and `quarantine` moves the message to the spam folder. Mail is not deleted or silently dropped, including mail that passed DKIM.
- A shared client, local CLI, MCP server, versioned D1 migration, OpenAPI contract, and repo-local setup skill.

All email bodies, subjects, headers, links, and attachments are untrusted. The service does not render HTML, open downloads, scan malware, promise exactly-once processing, or claim delivery after Cloudflare accepts a send.

## Preview limitations

- Live R2, D1, and Queue failure injection, retry, duplicate, orphan, and DLQ behavior are still being characterized.
- Near-limit MIME/parser behavior and active HTML/SVG download checks are not yet fully proved live.
- Bounce, suppression, soft-retry, and delivery-event synchronization remain incomplete.
- Installation still requires a Cloudflare account, a domain on Cloudflare DNS, Email Routing, and Email Sending eligibility.

See [the complete Phase 0 matrix](./docs/PHASE-0.md) for current proof boundaries. Security issues should be reported privately according to [SECURITY.md](./SECURITY.md); contributions are described in [CONTRIBUTING.md](./CONTRIBUTING.md).

## Security roadmap and cost watch

**APO-SEC-005 is an accepted MVP risk.** A public Worker can receive valid-looking invalid bearer tokens that still cause D1 lookups, and a known active mailbox can receive repeated large messages that consume Workers, R2, D1, and Queue resources. Application quotas and automatic traffic blocking remain roadmap work rather than hidden MVP behavior. The spam filter scores mail and can label it or move it to the spam folder. It does not reject, delete, or silently drop a message, so it does not cap ingress cost.

Roadmap items:

- configurable per-domain and per-mailbox ingress/storage budgets;
- platform or application rate limits for repeated authentication failures;
- retention controls and operator-visible usage breakdowns;
- tested emergency controls that distinguish API abuse from inbound-mail abuse without silently losing mail.

Before production use, configure Cloudflare cost monitoring:

1. Decide the maximum **usage-based overage** you are willing to pay in one billing cycle. Fixed-fee subscriptions are not included in Cloudflare's Billable Usage view.
2. In Cloudflare, open **Manage Account > Billing > Billable Usage > Create budget alert**. Create at least three account-wide email alerts at roughly 50%, 80%, and 100% of that overage tolerance, and include a second operator address where practical. Cloudflare currently offers these alerts to pay-as-you-go accounts, not Enterprise contract accounts. See [Cloudflare's budget-alert instructions](https://developers.cloudflare.com/billing/manage/budget-alerts/).
3. If the account's plan exposes per-product usage notifications, open **Notifications > Add > Billable Usage** and add thresholds for the available Workers, R2, D1, and Queues metrics. Product choices and thresholds depend on the plan and current Cloudflare UI; do not assume every metric is offered. See [usage-based billing notifications](https://developers.cloudflare.com/billing/understand/usage-based-billing/#usage-based-billing-notifications).
4. Review **Billable Usage** weekly and filter the daily cost chart by Workers, R2, D1, and Queues. A sudden change in one product is more actionable than the account total alone. See [Cloudflare's billable-usage dashboard guide](https://developers.cloudflare.com/billing/manage/billable-usage/).

Budget alerts are informational: they do not pause, cap, or stop usage. When an alert fires, identify the product and first spike date in Billable Usage, then inspect Workers request/error metrics, R2 storage and operations, D1 activity, and Queue backlog. Rotate an Agent Post Office token only when there is evidence of credential misuse. For inbound-mail abuse, disable only the affected mailbox when possible; pausing the Email Routing catch-all is an operator-approved emergency action because it affects every mailbox on the domain. Never copy message content or raw addresses into incident evidence.

## Development

After editing the canonical OpenAPI YAML, run `npm run openapi:generate`. The bundled `packages/worker/src/openapi.generated.json` is generated output; do not edit it directly. `npm run openapi:check` and CI verify exact source/artifact agreement and route/scope consistency.

Requirements: Node.js 20+ and npm.

```bash
npm install
npm test
npm run check
npm run build
```

The test suite has two gates:

- Node unit tests for boundary normalization, bearer handling, the client, and SMTP persistence failure ordering.
- Cloudflare workerd integration tests with real local D1 and R2 bindings for migrations, keyset pagination, tombstones, download headers, MIME parsing, attachment storage, queue redelivery, and idempotency replay.

## Sieve autoresponders

Automatic replies can run inside your Worker even when no agent process is connected. Agent Post Office supports a deliberately bounded Sieve autoresponder profile: one active script per mailbox, evaluated only for new inbound messages through a separate Automation Queue.

This example replies to messages sent to `support@example.com`, then suppresses another automatic reply to the same sender for seven days:

```sieve
require ["envelope", "vacation"];

if envelope :is "to" "support@example.com" {
  vacation :days 7 :subject "We received your message"
    "Thanks for writing. An agent will review your message.";
  stop;
}
```

The profile can match envelope and selected header metadata and send static plain-text `vacation` replies. It cannot inspect message bodies, redirect, forward, delete, reject, attach files, select arbitrary recipients, or run code. Standard safety checks suppress replies to mailing lists, bulk mail, automated messages, daemon senders, and the mailbox itself. Mail the spam filter flags in `tag` or `quarantine` mode does not enter this queue, so a vacation reply is not sent. `off` stores the score and leaves this queue unchanged.

Store and activation are separate operations:

```bash
node packages/cli/dist/index.js sieve validate --inbox <inbox-id> --file examples/sieve/installation-welcome.sieve
node packages/cli/dist/index.js sieve put --inbox <inbox-id> --name "Installation welcome" --file examples/sieve/installation-welcome.sieve
node packages/cli/dist/index.js sieve activate <script-id> --inbox <inbox-id>
```

No script is installed or activated by default. The included installation-welcome script is an inactive example; only the central `itworks@agentpostoffice.com` mailbox uses it.

TDD is mandatory for new behavior; see [AGENTS.md](./AGENTS.md).

## Spam filter

Inbound mail is scored from 0 to 100 while it is parsed, including mail that passed DKIM. The default score is additive content rules plus Authentication-Results weights. A DKIM pass adds no points and does not by itself decide the verdict. A score greater than or equal to the threshold is spam. The default threshold is 60. The filter never drops or deletes mail, and scoring fails open. It does not catch every spam message.

`SPAM_FILTER`, `SPAM_THRESHOLD`, `SPAM_LEARN`, and `SPAM_LEARN_MIN` are Worker variables for the whole instance. `SPAM_FILTER` is `off`, `tag` (the default), or `quarantine`. `SPAM_THRESHOLD` is an integer from 0 to 100 and defaults to 60. Block and allow rules, and an optional mode or threshold override, belong to one inbox. [Spam filter configuration](./docs/spam-filter.md) lists each setting.

The scoring core is the npm package `@agent-post-office/spam-filter` 0.1.1 (Apache-2.0), pinned exactly in `packages/worker`. `src/spam.ts` re-exports that package, and parsing calls it inside this Worker. The source of truth is https://github.com/Agent-Post-Office/agent-post-office-spam-filter. To change scoring, change it there, release a new version (tag push; see that repository's `RELEASING.md`), then bump the pin here.

## Configure Cloudflare application resources

Do not run this against an account until you have reviewed [docs/INSTALL.md](./docs/INSTALL.md) and [docs/PHASE-0.md](./docs/PHASE-0.md).

The installation guide offers two supported Cloudflare setup paths:

1. **Manual dashboard path:** the operator reviews and confirms Email Sending, Email Routing, DNS, and the catch-all-to-Worker rule in the Cloudflare dashboard.
2. **Agent-assisted path:** a local agent uses Wrangler and a scoped Cloudflare credential to provision and deploy resources, prints the proposed routing changes, and pauses for explicit approval before changing DNS or routing.

Both paths use the same self-hosted Worker, D1, R2, Queue, and application-token setup. The difference is who performs the Cloudflare Email Service onboarding. Manual DNS entry is not recommended because Cloudflare generates the DKIM key and manages the Email Service records.

```bash
npm run config:generate -- --mail-domain mail.example.com
```

The helper authenticates Wrangler, inspects/reuses or creates D1, R2, Queue, and DLQ resources, writes the ignored `packages/worker/wrangler.jsonc`, and applies migrations. It does not silently activate MX or routing.

See [Agent Post Office installation](./docs/INSTALL-REFERENCE.md#choose-a-cloudflare-setup-path) for the dashboard walkthrough, agent prompt contract, Wrangler commands, permissions, and approval boundaries.

## Upgrade existing deployments

Merging a release does not deploy any self-hosted Worker. Each operator or local agent upgrades its own instances with their existing Cloudflare bindings. Multiple instances use separate ignored named Wrangler configs plus an ignored non-secret deployment registry, and are upgraded serially with a stop-on-failure gate between instances.

See [the multi-instance upgrade runbook](./docs/UPGRADING.md) for inventory setup, named config generation, migration compatibility rules, dry runs, deployment, smoke checks, and Worker rollback.

## Agent-assisted Cloudflare setup

The repository includes the `agentpostoffice-setup` skill so an operator can give a local agent the repository path, exact mail domain, intended mailbox local parts, and a scoped Cloudflare credential. The agent must show every live change and stop for approval before deployment, DNS/MX changes, Email Routing activation, Email Sending onboarding, or a real message.

Interactive Wrangler OAuth is simplest:

```bash
npx wrangler login
npx wrangler whoami
```

A custom API token must be restricted to the intended account and zone. The setup path needs Workers Scripts, D1, R2, Queues, Email Sending, Zone Read, Zone Settings, and Email Routing Rules edit capabilities. General DNS Edit is only needed when the agent must directly replace an existing non-Cloudflare record. Never paste the token into chat, source, Wrangler variables, or evidence files.

Run the local gates before touching Cloudflare:

```bash
npm install
npm test
npm run check
npm run build
```

Then provision or reuse resources:

```bash
npm run config:generate -- --mail-domain example.com
```

Review the ignored `packages/worker/wrangler.jsonc`. Confirm the Worker name, full `MAIL_DOMAIN`, D1 ID, R2 bucket, Queue, DLQ, and Email Sending binding. `SPAM_FILTER` and `SPAM_THRESHOLD` are optional and default to `tag` and `60`. `SPAM_LEARN` defaults off. `SPAM_LEARN_MIN` defaults to `20`. Existing resources should be reused; renaming the product must not silently recreate storage or lose mailbox state.

Deploy and bootstrap the local credential:

```bash
npm run deploy
npm --workspace @agentpostoffice/worker run migrate:remote
```

There is no token-management npm script or application API. Follow the agent-operated Wrangler procedure in [docs/INSTALL.md](./docs/INSTALL-REFERENCE.md#5-deploy-migrate-and-create-an-application-token): generate the credential locally without printing it, insert only its digest and metadata into D1 with Wrangler, and pipe the raw value through `--token-stdin` directly into the operating-system credential store.

Create every intended mailbox before routing mail:

```bash
node packages/cli/dist/index.js inboxes create contact --display-name "Contact"
node packages/cli/dist/index.js inboxes create support --display-name "Support"
node packages/cli/dist/index.js inboxes list
```

Do not invent these local parts for an operator. Unknown and disabled recipients are rejected by the Worker.

### Inbound Email Routing cutover

Using an apex domain replaces its current inbound provider for every address on that domain. A dedicated mail subdomain is safer when an existing provider must remain active.

First follow the [migration checklist](./docs/INSTALL-REFERENCE.md#custom-domain-migration-checklist), including existing mail consumers and DNS backup. Before enabling routing, show:

- the current public MX records;
- the current Cloudflare-generated routing MX records and priorities;
- Cloudflare's managed routing SPF and DKIM records;
- the enabled catch-all Worker action targeting `agentpostoffice`;
- every existing MX record that will be removed.

Cloudflare refuses managed routing activation while a non-Cloudflare apex MX exists. Remove only the explicitly approved conflicting MX, enable routing immediately, and restore the previous MX if activation fails. Verify both Cloudflare state and public DNS afterward.

Wrangler 4.110.0 has an important limitation: it rejects `worker` actions for catch-all rules in local argument validation even though Cloudflare's Email Routing API accepts them. Configure the catch-all Worker action through the dashboard or supported API; do not substitute a `drop` or forwarding rule.

#### Keep one address in Google Workspace

One human-operated address can stay in Google Workspace while Agent Post Office handles every other address on the domain. Cloudflare must remain the only MX provider for the public domain:

```text
person@example.com  -> exact Cloudflare rule -> Google Workspace
everything else     -> catch-all Worker rule -> Agent Post Office
```

The Google destination must be a different, independently deliverable address. **Do not forward the public address to itself.** Forwarding `person@example.com` to `person@example.com` resolves through the same Cloudflare MX records and can loop instead of reaching Google.

For a Workspace account whose public user is `person@example.com`, Google documents an automatically assigned test-domain alias in the form `user@domain.test-google-a.com`, which becomes `person@example.com.test-google-a.com` in this example. Google documents this mechanism for coexistence and dual-delivery migrations. A mailbox on another Google-routed Workspace domain is also valid. Confirm that the chosen destination is supported for ongoing use by your Workspace configuration before cutover.

1. Create or retain the Google Workspace user for the one human address.
2. In **Email Routing > Destination Addresses**, add the distinct Google-deliverable address and complete Cloudflare's verification email.
3. Create an exact routing rule for `person@example.com` that forwards to that verified destination.
4. Keep the domain catch-all action pointing to the Agent Post Office Worker. Do not add Google MX records at the public apex.
5. In Gmail, send as the public `person@example.com` address. Configure Google's DKIM TXT record, normally at `google._domainkey`, alongside Cloudflare's separate DKIM selectors.
6. Publish exactly one SPF record at the public domain authorizing both systems:

   ```text
   v=spf1 include:_spf.mx.cloudflare.net include:_spf.google.com ~all
   ```

   Do not publish a second SPF record. Keep a single DMARC policy for the domain and verify that both a Google-sent message and an Agent Post Office message pass aligned DKIM or SPF.
7. Test all three routes from an external sender: the Google address reaches Workspace, an active APO address reaches the Worker, and an unknown address is rejected.

References: [Cloudflare routing rules and verified destinations](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/), [Cloudflare hybrid SPF and DKIM guidance](https://developers.cloudflare.com/email-service/configuration/domains/), [Google Workspace test-domain aliases](https://support.google.com/a/answer/9228551), and [Google Workspace DKIM setup](https://support.google.com/a/answer/174124).

### Outbound Email Sending onboarding

Email Routing does not enable arbitrary-recipient sending. Until Email Sending is onboarded, Cloudflare may return `E_RECIPIENT_NOT_ALLOWED` for replies to unverified destinations.

Use **Email Service > Email Sending > Onboard Domain** and leave the subdomain blank to send from the apex. Expand **Review DNS records that will be added** before selecting **Done**. Cloudflare currently proposes:

- three bounce MX records at `cf-bounce.<domain>`;
- bounce SPF at `cf-bounce.<domain>`;
- managed DKIM at `cf-bounce._domainkey.<domain>`;
- a DMARC record at `_dmarc.<domain>`.

Stop if `_dmarc.<domain>` already exists. Decide explicitly whether to preserve reporting destinations such as `rua=mailto:...`, merge them into the proposed policy, or replace the record. Two DMARC records are invalid, and onboarding must not silently discard an existing reporting address.

Cloudflare generates the outbound `Message-ID`; Agent Post Office must not submit a custom one. Threaded replies preserve allowed `In-Reply-To` and `References` headers.

### Mandatory live proof

After DNS propagation, send a non-sensitive test from an external provider. Poll, inspect, and acknowledge it without copying sender, recipient, subject, or body into evidence:

```bash
node packages/cli/dist/index.js messages list --state unprocessed --direction inbound
node packages/cli/dist/index.js messages get <message-id>
node packages/cli/dist/index.js messages ack <message-id>
```

Then make an explicitly approved threaded reply with a fresh idempotency key:

```bash
node packages/cli/dist/index.js reply <message-id> \
  --text "Received successfully." \
  --idempotency-key <unique-key>
```

Never reuse an idempotency key after a failed or uncertain attempt. `accepted` means Cloudflare accepted the send, not that the destination delivered it. Complete every gate in [docs/PHASE-0.md](./docs/PHASE-0.md), including SPF/DKIM/DMARC header verification, unknown-recipient rejection, failure injection, MIME fidelity, real reply threading, and delivery observability.

### Setup troubleshooting

| Symptom | Meaning and action |
| --- | --- |
| `Non-Cloudflare MX records exist` | Cloudflare will not enable routing until the approved conflicting apex MX is removed. Use rollback protection. |
| Catch-all CLI says only `forward` or `drop` is supported | Use the dashboard or Email Routing API for the catch-all `worker` action. |
| `Provided readable stream must have a known length` | An old Worker build passed the inbound stream directly to R2. Deploy the fixed build, which materializes the size-bounded stream into exact fixed-size bytes. |
| Cloudflare activity says the Worker threw a temporary exception | Inspect Workers Observability. Do not convert infrastructure failures into permanent `setReject()` policy failures. |
| `custom header 'Message-ID' is not allowed` | Deploy the fixed reply builder and let Cloudflare generate `Message-ID`. |
| `E_RECIPIENT_NOT_ALLOWED` | Email Sending is not onboarded for arbitrary-recipient delivery, or the account lacks the required entitlement. Review onboarding and plan eligibility. |
| Replies bounce with `550`/`554` (for example, `5.7.1 Relay access denied`) at the old provider | Check authoritative MX and Email Routing status; imported provider records may still direct mail there. After fixing routing and proving receipt, ask the sender to resend permanently bounced mail. |
| A test is absent after an MX cutover | The sender may cache the previous MX for its TTL. Check Cloudflare's routing activity before assuming DNS failed. |

Create, list, scope, expire, and revoke application tokens through the agent-operated Wrangler D1 procedure in [docs/INSTALL.md](./docs/INSTALL-REFERENCE.md#5-deploy-migrate-and-create-an-application-token). Agent Post Office application code only reads token rows. Raw tokens must never appear in command arguments, chat, logs, or evidence.

## Basic API use

Public `GET /` links to documentation and `GET /openapi.json`, which serves JSON generated from the canonical [OpenAPI YAML](./packages/openapi/spec/openapi.yaml). Discovery requires no bearer and exposes no account or mailbox data. Protected operations remain under `/v1`.

| Operation | Route | Required scope |
| --- | --- | --- |
| Send a new message | `POST /v1/messages` | `messages:send` |
| Reply to an inbound message | `POST /v1/messages/{message_id}/reply` | `messages:reply` |

Both requests require an `Authorization: Bearer <key>` header and an `Idempotency-Key` of 8–200 visible ASCII characters. Send uses `{ "inbox_id": "<active-inbox-id>", "to": "recipient@example.com", "subject": "Example", "text": "Message body" }`. Reply uses `{ "text": "Reply body" }`; the original inbound message selects the sender inbox, recipient, subject, and thread headers. Either operation may use `html` instead of `text`. The sender inbox must belong to the deployment's mail domain.

Check three readiness gates separately:

1. **Valid key:** an authenticated read succeeds; `401 unauthorized` means the key is missing, invalid, expired, or revoked.
2. **Sufficient scopes:** inspect nonsecret key metadata for the operation's scope. A valid key lacking it receives `403 insufficient_scope`. Successful reads alone do not establish send permission.
3. **Approved POST-capable tool path:** the tool must be permitted to submit authenticated POSTs and transport the domain's credential securely. A vault that only fills browser forms does not by itself provide a shell or write-fetch path. Discovery does not supply a compose UI or change tool permissions.

Keep each domain's key with its matching deployment, outside URLs, logs, and source. An actual send/reply test requires explicit operator approval. `accepted` means Cloudflare accepted the request, not confirmed delivery.

```bash
curl -sS https://agentpostoffice.example.workers.dev/v1/messages?state=unprocessed\&order=asc\&limit=25 \
  -H "Authorization: Bearer $AGENTPOSTOFFICE_TOKEN"
```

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

Self-hosters on a custom domain can instead add a Cloudflare configuration rule that turns Browser Integrity Check off for the Agent Post Office paths only. The tradeoff is that those paths then skip that check for every client. On `*.workers.dev` the zone setting is Cloudflare's.

A message remains `unprocessed` until explicitly acknowledged:

```bash
curl -sS -X PATCH https://agentpostoffice.example.workers.dev/v1/messages/msg_123 \
  -H "Authorization: Bearer $AGENTPOSTOFFICE_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"state":"processed"}'
```

List filters combine. `thread_id` is an exact match on the stored thread id. The caller can read every inbox in this single-operator deployment; pass `inbox_id` to keep the thread inside one mailbox. A thread id that exists only in another inbox is omitted. Rows whose `thread_id` is still NULL, including legacy roots from before thread links were stored, are not returned by that filter. `replied=true|false` selects inbound messages with or without an accepted reply and is rejected with `direction=outbound`. `archived=true|false` selects messages with or without an archive timestamp. Archived messages stay in the default feed when `archived` is omitted, so existing polls keep seeing them.

Archive is separate from processed state and from `replied_at`. The same `messages:update` PATCH accepts `archived: true` or `archived: false`:

```bash
curl -sS -X PATCH https://agentpostoffice.example.workers.dev/v1/messages/msg_123 \
  -H "Authorization: Bearer $AGENTPOSTOFFICE_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"archived":true}'
```

`archived: true` sets `archived_at` when it is empty and leaves an existing timestamp in place. `archived: false` clears it. Neither changes `state` or `replied_at`.

Spam is a folder, separate from archive. `folder=inbox|spam|all` selects it. The default feed uses inbox, so spam-folder messages stay out until the caller asks for them. `GET /v1/messages/{id}` still returns a spam-folder message, including `folder` and `spam` (`verdict`, `score`, `reasons`).

Inbound mail is scored while it is parsed. Instance variables and per-inbox overrides are listed in [Spam filter](./docs/spam-filter.md). `SPAM_FILTER` is `off`, `tag`, or `quarantine` (default `tag`). `SPAM_THRESHOLD` is an integer from 0 to 100 (default `60`). A score greater than or equal to the threshold is spam: with the default, 59 is ham and 60 is spam. Each content signal is at most 19 points, so one signal plus a DMARC failure (40) stays at 59. Flagging needs several signals to agree. `tag` adds the `spam` label and leaves the message in inbox. `quarantine` moves it to the spam folder and adds the same label. `off` stores the score and verdict and does not label, move, or change Sieve. This filter never drops or rejects mail, and it never calls `setReject`. If scoring throws, parsing fails open: the message stays stored, the score columns stay empty, and Sieve still runs. `Authentication-Results` is stored from new deliveries onward. A passing result does not by itself mark mail as spam or as not spam. A missing or unreadable authentication header adds no points. A row in `inbox_spam_settings` overrides the two variables for one inbox (`mode`, `threshold`; a null column inherits the deployment value).

List checks run in this order: sender block, sender allow, domain block, domain allow, then the heuristics. A sender on both the allow list and the block list is spam (`block_sender`). An exact sender allow beats a domain block. An exact sender block beats a domain allow. Domain rules match case-insensitively and include subdomains, so `Example.COM` matches `a@example.com` and `a@sub.example.com`.

`tag` and `quarantine` do not enqueue Sieve for mail they flag. A later Automation Queue task also returns before sending when the message is in the spam folder or carries the `spam` label. `off` does not flag the message, so an active vacation script still runs.

```sql
INSERT INTO inbox_spam_settings (inbox_id, mode, threshold, updated_at)
VALUES ('inb_example', 'quarantine', 60, '2026-11-06T00:00:00.000Z')
ON CONFLICT(inbox_id) DO UPDATE SET
  mode = excluded.mode,
  threshold = excluded.threshold,
  updated_at = excluded.updated_at;
```

`POST /v1/messages/{id}/mark-spam` and `POST /v1/messages/{id}/mark-not-spam` require `messages:update`. They move `folder`, add or remove the `spam` label, set the verdict, and append `operator_mark` to the stored reasons. They leave the score unchanged. Optional `also_block_sender`, `also_block_domain`, `also_allow_sender`, and `also_allow_domain` edit that inbox's block and allow rules in `inbox_spam_rules` and also require `inboxes:manage`. If the list scope is missing, the message stays where it was. The MCP tools `mark_spam` and `mark_not_spam` call the same routes.

```bash
curl -sS -X POST https://agentpostoffice.example.workers.dev/v1/messages/msg_123/mark-spam \
  -H "Authorization: Bearer $AGENTPOSTOFFICE_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"also_block_sender":true}'
```

`SPAM_LEARN` is `on`, `true`, or `1` to train a per-inbox naive Bayes model from those marks. Unset, `off`, `0`, and `false` leave scoring byte-for-byte on the rules above, and the mark routes do not change token counts. Set `SPAM_LEARN` to `on` in the Worker vars when this instance should learn. `packages/worker/wrangler.jsonc.example` keeps the value `off` so other self-hosters stay on the rules filter. Each mark stores one training row. Marking the same message again does not add the tokens a second time. Flipping spam to not-spam, or back, moves the counts once. The model reads the subject, the decoded text body, the sender domain, and URL hosts. It stays quiet until the inbox has `SPAM_LEARN_MIN` marks in each class (default 20). After that, a spam posterior of at least 0.90 adds one signal, `bayes_spam_0.97` for a posterior of 0.97. The points scale from 0 at 0.90 to a cap of 52 at 1.00. 52 is the default threshold minus the smallest other positive weight (8), so Bayes alone stays ham and Bayes plus any one other content or authentication signal reaches 60. A ham posterior adds nothing, so learning cannot hide a rules hit. If the classifier or its count tables fail, parsing keeps the rules score. Mail is still never dropped.

`GET /v1/inboxes/{inbox_id}/spam-training` requires `messages:update` and returns `spam_messages`, `ham_messages`, `tokens`, `min_marks`, `learning`, and `ready`. It does not change mail. Until migration `0008` is applied that route returns HTTP 503 `migration_pending`. Marks and rules scoring still work from `0007`.

`POST /v1/inboxes/{inbox_id}/spam-training` backfills marks that already exist, including marks made while `SPAM_LEARN` was off. It needs the same `messages:update` scope. Each call trains one page (`limit` defaults to 25 and cannot exceed 100). Repeat with `cursor` set to `next_cursor` until `done` is true. A message already in `message_spam_training` is unchanged, so a second run does not count it again. A mark flipped before the backfill counts once, in its final class. An unreadable raw message is skipped and counted, and the rest of the page still trains. Scoring ignores those counts until `SPAM_LEARN` is on. The first inbound message after `SPAM_LEARN` is on also runs one page when that inbox has no training rows and no class-count row. That pass does not loop. Use this endpoint to finish a larger inbox.

```bash
curl -sS https://agentpostoffice.example.workers.dev/v1/inboxes/inb_example/spam-training \
  -H "Authorization: Bearer $AGENTPOSTOFFICE_TOKEN"
```

```bash
node packages/cli/dist/index.js messages list --unanswered --thread <thread-id> --inbox <inbox-id>
node packages/cli/dist/index.js messages list --archived
node packages/cli/dist/index.js messages list --unarchived
node packages/cli/dist/index.js messages list --folder spam
node packages/cli/dist/index.js messages list --folder all
node packages/cli/dist/index.js messages archive <message-id>
node packages/cli/dist/index.js messages unarchive <message-id>
node packages/cli/dist/index.js messages spam <message-id> --block-sender
node packages/cli/dist/index.js messages not-spam <message-id> --allow-sender
node packages/cli/dist/index.js messages training --inbox <inbox-id>
node packages/cli/dist/index.js messages training-backfill --inbox <inbox-id>
```

`--unanswered` is an alias for `replied=false`. The CLI rejects it with `--direction outbound` before the request, matching the API's `400 invalid_filter` response. `--folder` is `inbox`, `spam`, or `all`. Omitting it uses the API default, which is inbox. `messages spam` and `messages not-spam` call the mark routes. `--block-sender`, `--block-domain`, `--allow-sender`, and `--allow-domain` map to the optional list edits and need `inboxes:manage` as well as `messages:update`. `messages training --inbox` calls `GET /v1/inboxes/{inbox_id}/spam-training` and needs `messages:update`. `messages training-backfill --inbox` calls the backfill, one page per run, and accepts `--limit` and `--cursor`. Repeat it until `done` is true.

Send and reply requests require an `Idempotency-Key`. Reusing the key with different content returns a conflict; once an attempt begins, that key never sends again.

## Remote MCP

`POST /mcp` is served by the same Worker you already deploy in your Cloudflare account. There is no separate service and no extra infrastructure. Deploy that Worker and apply its D1 migrations. The endpoint is included. It does not add a migration of its own. Each install has its own URL. There is no central Agent Post Office service and no hosted connector.

Authentication is a bearer token in the form `apo_<key_id>_<secret>`. The key id is 6 to 64 characters from `A-Z`, `a-z`, `0-9`, and `-`. The secret is 40 to 64 characters from `A-Z`, `a-z`, `0-9`, `_`, and `-`. That is the same token the REST API accepts. Do not put it in the URL or in logs.

`tools/list` returns only the tools whose scope that key holds. A tool outside those scopes is disabled, and calling it does not run. Give a remote client the least privilege it needs. Start with `messages:read`. Add `messages:update`, `messages:reply`, or `messages:send` only when that client must acknowledge, archive, mark spam, inspect spam training, reply, or send. Blocking or allowing a sender also needs `inboxes:manage`. A remote client is more exposed to prompt injection from mail than a process on your machine. The other scopes are `messages:delete`, `inboxes:manage`, `sieve:read`, and `sieve:manage`.

The CLI does not create keys. Create this client key with the script below after the Worker and its D1 migrations exist. It uses the same local generate, digest, and D1 insert steps as [Create an application token](./docs/INSTALL-REFERENCE.md#5-deploy-migrate-and-create-an-application-token). The label is `mcp-remote`. `APO_SCOPES` defaults to `["messages:read"]`. Export a different JSON array first when this client also needs `messages:update`, `messages:reply`, or `messages:send`. The insert stores the SHA-256 digest and that scopes JSON. It does not contain the raw token. This script does not call `config set`.

Running `node packages/cli/dist/index.js config set --url https://<your-worker> --token-stdin` with this key replaces the CLI token. That command writes the one operating-system keyring entry for service `agentpostoffice`, account `default`.

### Create a remote MCP key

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

The script writes the raw token to a new file and does not print it. `umask 077` makes that file mode `0600`. It refuses to replace an existing file or symlink. The default path is `$HOME/.config/agentpostoffice/mcp-remote-token`. Set `APO_MCP_TOKEN_FILE` to choose another new path. Delete the file after the client has the header value.

The [revoke snippet](./docs/INSTALL-REFERENCE.md#5-deploy-migrate-and-create-an-application-token) expects the 16-character lowercase hex key id that `randomBytes(8).toString("hex")` generates here. Take that id from the `mcp-remote` row of the metadata query. The revoke check is `^[a-f0-9]{16}$`.

Put the token in the header below.

```json
{
  "mcpServers": {
    "agentpostoffice": {
      "url": "https://<your-worker>/mcp",
      "headers": {
        "Authorization": "Bearer apo_<key_id>_<secret>"
      }
    }
  }
}
```

`POST` is the only method. Any other method returns `405` with `Allow: POST`. The body must be a single JSON-RPC object. `Content-Type` must be `application/json`. `Accept` must include both `application/json` and `text/event-stream`. `MCP-Protocol-Version` is optional. If you send it, the value must be `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, or `2024-10-07`. The server is stateless: it does not issue `Mcp-Session-Id`, and `tools/list` does not depend on an earlier `initialize` on the same connection.

```bash
curl -sS -X POST "https://<your-worker>/mcp" \
  -H "Authorization: Bearer apo_<key_id>_<secret>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'

curl -sS -X POST "https://<your-worker>/mcp" \
  -H "Authorization: Bearer apo_<key_id>_<secret>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

Python `urllib` clients that receive HTTP 403 with body `error code: 1010` are blocked by Cloudflare's Browser Integrity Check on `*.workers.dev` before this endpoint runs. Set a descriptive User-Agent such as `my-agent/1.0`, or use `requests` or `httpx`. See [Python urllib returns HTTP 403](#python-urllib-returns-http-403).

A JSON array body is a JSON-RPC batch and is rejected with HTTP 400. A body larger than 1200000 bytes is rejected with HTTP 413. A tool result larger than 1048576 bytes is refused as `output_too_large` and does not include the payload. That output cap also applies to the local stdio server. There is no separate application rate limit and no browser CORS on `/mcp`.

Message output is labeled `untrusted_content: true`. `get_attachment` returns one attachment as base64 after checking its stored size and SHA-256 checksum. The caller must pass `acknowledge_untrusted_bytes: true`. Attachments larger than 131072 bytes are refused. `get_message_html` requires `acknowledge_untrusted_html: true`. `activate_sieve_revision`, `disable_sieve`, `delete_message`, and `delete_messages` require `confirmed: true`. `send_message` and `reply_to_message` do not. They require `messages:send` or `messages:reply` and an idempotency key.

| Tool | Scope |
| --- | --- |
| `list_inboxes` | `messages:read` |
| `poll_messages`, `get_message`, `get_message_html`, `get_attachment_metadata`, `get_attachment` | `messages:read` |
| `acknowledge_message`, `set_message_archived`, `mark_spam`, `mark_not_spam`, `get_spam_training`, `backfill_spam_training` | `messages:update` |
| `reply_to_message` | `messages:reply` |
| `send_message` | `messages:send` |
| `delete_message`, `delete_messages` | `messages:delete` |
| `create_inbox`, `set_inbox_active` | `inboxes:manage` |
| `list_sieve_scripts`, `validate_sieve_script`, `test_sieve_revision` | `sieve:read` |
| `store_sieve_revision`, `activate_sieve_revision`, `disable_sieve` | `sieve:manage` |

The local stdio server is still available for a process on the same machine. It exposes the table above plus `save_raw_message` and `save_attachment`, which `POST /mcp` does not. Those two tools require `confirmed: true`, accept only a filename, and create a new `0600` file inside `AGENTPOSTOFFICE_DOWNLOAD_DIR`. They never open the saved bytes. The download directory defaults to `~/Downloads/agentpostoffice`. The bytes they write are capped at 10485760 bytes.

```bash
AGENTPOSTOFFICE_URL=https://<your-worker> \
AGENTPOSTOFFICE_TOKEN='apo_<key_id>_<secret>' \
AGENTPOSTOFFICE_DOWNLOAD_DIR="$HOME/Downloads/agentpostoffice" \
node packages/mcp/dist/index.js
```

## Production status

Local tests cannot establish Cloudflare's real SMTP failure/retry semantics, Email Sending entitlement, SPF/DKIM/DMARC results, or delivery observability. Those claims remain blocked on the live, disposable-domain Phase 0 run. Do not mark setup complete until every gate in [docs/PHASE-0.md](./docs/PHASE-0.md) has evidence.
