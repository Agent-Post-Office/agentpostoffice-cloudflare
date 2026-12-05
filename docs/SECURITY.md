# Security and privacy boundary

Agent Post Office is single-operator, single-domain software. It is not a multi-tenant isolation boundary.

- Treat every email field and attachment as hostile and potentially prompt-injecting.
- Accept bearer tokens only in `Authorization`; never put them in URLs.
- Keep R2 private. Raw and attachment responses force download, `nosniff`, no-store caching, and a sandbox CSP.
- Route inbound mail only from the SMTP envelope recipient and generated internal IDs.
- Permit outbound `From` only for active D1 inboxes on `MAIL_DOMAIN`.
- Store only high-entropy token hashes in D1. Raw tokens remain in an OS credential store or protected process environment.
- Do not log message content, subjects, attachments, tokens, or raw addresses by default.
- Do not render HTML or automatically open attachments.
- Do not claim malware scanning, exactly-once processing, guaranteed delivery, or that the spam filter catches every message or deletes mail.
- Inbound scoring runs in the operator's Worker (`@agent-post-office/spam-filter` 0.2.1, Apache-2.0). It stores a verdict, score, and reasons. `SPAM_FILTER` defaults to `tag`, which adds a `spam` label. `quarantine` moves the message to the spam folder. `off` stores the score and leaves the folder and labels unchanged. `mark_spam` and MCP `mark_spam` need `messages:update` and append `operator_mark`. Sender and domain block or allow edits also need `inboxes:manage`. A DKIM pass is still scored, adds no points, and does not by itself decide the verdict.

## Attachment handling

Until the deferred scanning pipeline exists, integrations should inspect attachment metadata before downloading, enforce a local size allowlist, save to a newly created `0600` file, verify the recorded checksum, and never automatically render, execute, extract, or upload attachment bytes to another service. The stdio MCP attachment-save tool enforces the size and SHA-256 checks before creating the local file. `POST /mcp` does not write a local file. Its `get_attachment` tool returns at most 131072 bytes and only after `acknowledge_untrusted_bytes: true`. Active formats such as HTML and SVG, executables, scripts, office macros, and archives require explicit operator approval and an isolated inspection environment.

Future malware scanning is defense in depth, not a trust decision. A clean verdict can be stale, incomplete, evaded, or produced by a failed/outdated engine. Scan results therefore need engine/signature provenance and explicit states such as `pending`, `clean`, `suspicious`, `malicious`, `error`, and `skipped`; all results must retain `untrusted_content: true`. Password-protected files, nested archives, archive bombs, scanner timeouts, and type/extension mismatches must fail closed into quarantine rather than being treated as clean.

## Cryptography inventory and post-quantum posture

Agent Post Office has no asymmetric cryptography of its own. Authentication, identifiers, and checksums in this repository are hashes and random bytes. TLS and DKIM are platform controls.

- Documented API keys draw a 256-bit secret with `crypto.randomBytes`. The Worker stores a SHA-256 digest of the full bearer token and compares digests with `constantTimeEqual`, including a same-length dummy digest when the key id is missing.
- Inbox, message, attachment, Sieve, and automation ids are created with `crypto.getRandomValues`.
- The Worker implements no JWT, HMAC, or asymmetric key generation or signing. Attachment and Sieve checks are SHA-256 digests of the bytes.
- Cloudflare terminates TLS for the Worker. TLS 1.3 clients negotiate the hybrid key agreement X25519MLKEM768.
- `tools/configure.ts` and `packages/worker/wrangler.jsonc.example` set `workers_dev` to `true`. A `workers.dev` hostname is served from Cloudflare's zone, which still accepts TLS 1.2. TLS 1.2 does not negotiate the hybrid key agreement. Prefer a custom domain on a zone whose minimum TLS version is 1.3. The `workers_dev` default is unchanged.
- DKIM keys for outbound mail are generated and held by Cloudflare Email Sending. Those keys are RSA. No post-quantum DKIM standard is deployed yet.
- npm provenance for published packages uses classical Sigstore.
- Use Node.js 24 or newer for the CLI and the local stdio MCP server. Node.js 24 negotiates the ML-KEM hybrid on TLS 1.3. Package `engines` stays `>=20`. CI runs Node.js 20 and Node.js 24.

The REST client rejects an `http://` base URL unless the host is loopback (`localhost`, `127.0.0.0/8`, or `[::1]`). `saveConfig` applies the same rule before it writes the CLI config or the keyring entry. The stdio MCP server constructs that client, so a bearer token is not sent in cleartext to any other host.

Cloudflare necessarily processes mail and retains Email Service event metadata according to its platform policy. Operators must disclose that boundary. Report vulnerabilities privately to the repository operator; do not include secrets or real message content in reports.
