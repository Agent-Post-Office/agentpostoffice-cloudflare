---
name: agentpostoffice-setup
description: Provision, upgrade, resume, verify, or diagnose self-hosted Agent Post Office deployments in the user's Cloudflare account. Use for Agent Post Office setup, multi-instance upgrades, D1/R2/Queue creation, Wrangler configuration, Email Sending onboarding, Email Routing catch-all activation, token creation, mailbox bootstrap, DNS review, or the mandatory live Phase 0 proof.
---

# Agent Post Office setup

Work from the Agent Post Office monorepo root. Read `docs/INSTALL.md` and `docs/PHASE-0.md` before initial setup or live mail changes. Read `docs/UPGRADING.md` before changing an existing deployment.

## Guardrails

- Never deploy, change DNS/MX, activate routing, or send real mail without explicit user authorization.
- Never print or store Cloudflare tokens or Agent Post Office bearer tokens in logs, source, chat summaries, or evidence.
- Show DNS and routing changes before applying them.
- Reuse matching resources. Never delete or recreate resources merely to make setup simpler.
- Do not broaden a Cloudflare token without identifying the failing operation and required permission.
- Do not claim production readiness from local tests. Record each live Phase 0 gate separately.

## Workflow

1. Verify Node.js 20+, npm, local Wrangler, repository location, working tree state, Cloudflare identity, Workers Paid eligibility, zone ownership, and the full user-selected `MAIL_DOMAIN`.
2. Run `npm install`, `npm test`, `npm run check`, and `npm run build`. Stop on failure.
3. Ask the user to create a least-privilege Cloudflare token if none is available. Keep it outside the Worker and repository.
4. Run `npm run config:generate -- --mail-domain <domain>`. Inspect the generated `packages/worker/wrangler.jsonc`; confirm D1, R2, Queue, DLQ, Worker, and binding names.
5. Deploy the Worker and apply remote migrations. Follow section 5 of `docs/INSTALL-REFERENCE.md`: generate the first token in a non-exported local shell variable, insert only its digest and metadata with `wrangler d1 execute`, and pipe the raw token through `--token-stdin` directly into the OS keyring. Never print or repeat it. Before production use, have the operator configure or explicitly defer the budget and usage alerts in the README security roadmap. `POST /mcp` is on that same Worker at `https://<worker>/mcp`. It needs no extra service. A remote client sends `Authorization: Bearer apo_<key_id>_<secret>`. Prefer `messages:read` unless that client must update, reply, or send.
6. Create at least one operator-selected mailbox through the CLI before inbound routing. Never invent `support`, `contact`, or another local part.
7. Run `npm run dns:install -- --mail-domain <domain> --dry-run` and show that plan. It is the default Path B flow: catch-all Worker rule, then Email Routing enable, then the Email Sending subdomain and any missing bounce, SPF, DKIM, and DMARC records. The Worker name is read from `packages/worker/wrangler.jsonc`. Apply with the same command without `--dry-run` only after the operator approves the plan. The installer does not delete DNS records. It keeps an existing SPF or DMARC record unless `--replace-existing-auth` is set. It does not enable Email Routing when the catch-all update fails. If Email Routing is already enabled, do not pass `--set-catch-all` unless the operator agrees to replace custom routing rules, a forward catch-all, or a catch-all aimed at a different Worker. A drop catch-all with no custom rules is not that case. The rules list includes the catch-all; do not treat that row as a custom rule. It does not send mail.
8. Do not leave the catch-all on `drop`. If `dns:install` stops because a non-Cloudflare MX remains, ask the operator to delete that record; do not delete it yourself.
9. Run all fourteen gates in `docs/PHASE-0.md`, including real inbound polling/acknowledgement, arbitrary-recipient send, threaded reply, failure injection, MIME hashes, DNS authentication, and delivery observability.
10. If the operator used the README prompt that explicitly authorizes the public installation check, send exactly one non-sensitive message from an active mailbox to `itworks@agentpostoffice.com` with a fresh idempotency key. This may be counted once as an approximate verified installation and is not consent for future email. Ask before sending when that explicit authorization is absent.
11. Write sanitized generated-ID evidence under `docs/phase-0-results/`. Mark setup complete only if every gate passes; otherwise revise the architecture or report the exact blocker.

## Resuming

Inspect the generated Wrangler config and live resource lists before running creation commands. Treat an existing resource with matching name and binding as reusable only after confirming its account, zone, and purpose. Reapply versioned migrations safely, then continue from the first unproven Phase 0 gate.

## Upgrading multiple instances

Use the ignored registry and one named Wrangler config per instance from `docs/UPGRADING.md`. Run the release preflight once, then upgrade instances serially. Verify identity, bindings, migration mode, dry run, deployment, health, and read-only authenticated smoke checks for one instance before touching the next. Stop the fleet rollout on any failure. Never store credentials or mail data in the registry, and never assume Worker rollback reverses D1.

`0005_message_archived.sql` adds nullable `archived_at` with no backfill, and `0006_message_thread_feed.sql` adds the thread-list index. Apply `0005` before archive filters. The default message feed still works if the Worker is deployed first; `archived` filters and archive updates return HTTP 503 `migration_pending` until `0005` is applied. `0007_message_spam.sql` adds `messages.folder` defaulting to inbox, spam score columns, per-inbox spam settings, and partial feed indexes. The default feed still works before `0007`. Explicit folder filters and spam marks return HTTP 503 `migration_pending` until it is applied. Apply `0007` before relying on quarantine. `0008_spam_learn.sql` adds per-inbox Bayes count tables and does not rewrite messages. `SPAM_LEARN` stays off until the operator sets it to `on`. Apply 0007, then 0008, then deploy, then backfill existing marks with `messages training-backfill` (or `POST /v1/inboxes/{inbox_id}/spam-training`) until `done` is true. Spam-training reads and that backfill return HTTP 503 `migration_pending` until `0008` is applied. Rolling the Worker back leaves the new columns and tables in place; see `docs/UPGRADING.md` before dropping them.
