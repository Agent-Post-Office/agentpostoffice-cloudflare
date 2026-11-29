# Agent Post Office installation

## Default path

Use Node.js 20+ and npm, a domain whose Cloudflare zone name is the mail domain (for example `example.com`), and a Cloudflare account with Workers Paid and Email Sending eligibility. Authenticate with `npx wrangler login`, or with a scoped API token in `CLOUDFLARE_API_TOKEN`. Keep credentials out of chat and source files.

`npm run dns:install` is the default email DNS setup. It points the catch-all at the deployed Worker before enabling Email Routing, onboards Email Sending, and creates any sending DNS records that are still missing. Deploy the Worker and create at least one inbox before running it.

### Commands

From a clone of this repository, replacing `example.com` with the mail domain:

```bash
git clone https://github.com/Agent-Post-Office/agentpostoffice-cloudflare.git
cd agentpostoffice-cloudflare
npm install
npm test
npm run check
npm run build
npx wrangler login
npm run config:generate -- --mail-domain example.com
npm run deploy
npm --workspace @agentpostoffice/worker run migrate:remote
```

Review the generated Worker, account, bindings, and `MAIL_DOMAIN` before deployment. Create the application credential with the [first-token procedure](./INSTALL-REFERENCE.md#5-deploy-migrate-and-create-an-application-token). That procedure uses `wrangler d1 execute` and `--token-stdin` so the raw token is not a command argument. Then create the inboxes you chose:

```bash
node packages/cli/dist/index.js status
node packages/cli/dist/index.js inboxes create research --display-name "Research Agent"
node packages/cli/dist/index.js inboxes list
```

Print the DNS plan, then apply it:

```bash
npm run dns:install -- --mail-domain example.com --dry-run
npm run dns:install -- --mail-domain example.com
```

`--dry-run` calls only read endpoints, plus the read-only sending-subdomain preview, and writes nothing. The command without `--dry-run` prints the plan and then writes. Re-running skips Email Routing, the catch-all, the sending subdomain, and DNS records that already match. The installer does not delete DNS records and does not send mail.

### Token permissions

A Wrangler login works for this command. A custom token used only for `dns:install` needs these permissions and no others. Restrict it to the account and zone.

| Scope | Permission | API group | Used for |
| --- | --- | --- | --- |
| Account | Workers Scripts: Read | Workers Scripts Read | Confirm the Worker exists before any routing change. |
| Account | Email Sending: Edit | Email Sending Write | Create the sending subdomain. Reading its DNS records also accepts Email Sending Read. |
| Zone | Zone: Read | Zone Read | Resolve the zone. |
| Zone | Zone Settings: Edit | Zone Settings Write | Enable Email Routing, which adds and locks MX and SPF. |
| Zone | Email Routing Rules: Edit | Email Routing Rules Write | Point the catch-all at the Worker. |
| Zone | DNS: Read | DNS Read | List records so a re-run skips ones that already match. |
| Zone | DNS: Edit | DNS Write | Create sending records that are still missing. |

`config:generate` and `npm run deploy` need the separate bootstrap permissions in the [installation reference](./INSTALL-REFERENCE.md#path-b-credential): Workers Scripts Edit, D1 Edit, Workers R2 Storage Edit, and Queues Edit. One token can hold both sets. Do not use a global API key. Email Routing Addresses and Workers Routes are not required for this default path.

### What the DNS command changes

The catch-all is set before Email Routing is enabled.

1. It sets the catch-all matcher to the deployed Worker and enables the rule, with `PUT /zones/{zone_id}/email/routing/rules/catch_all`, then confirms the rule with a GET. It never writes a `drop` action. If that update fails, or the GET is not that Worker, the command stops and does not enable Email Routing. The Worker name is `--worker-name`, or the `name` in `packages/worker/wrangler.jsonc` from `config:generate`. On a zone that already has Email Routing, `--set-catch-all` is required when custom routing rules exist, or when the catch-all is a forward or a different Worker. A drop or disabled drop catch-all with no custom rules, including the catch-all row that the rules list also returns, is still pointed at this Worker without that flag. Without the flag, apply exits 1 and does not change the catch-all. `--dry-run` only prints that intake change.
2. It enables Email Routing with `POST /zones/{zone_id}/email/routing/dns`. Cloudflare adds and locks that zone's MX and SPF records. With `--replace-existing-auth`, a single differing apex SPF record is updated in place before this call. If the enable call leaves more than one apex SPF record, the command fails and does not delete either record.
3. It creates the Email Sending subdomain with `POST /zones/{zone_id}/email/sending/subdomains`.
4. It publishes bounce MX, bounce SPF, DKIM, and DMARC when those records are missing. DMARC is created only when the zone has none. An existing SPF or DMARC record is kept unless you pass `--replace-existing-auth`. That flag updates the existing record in place. It still does not delete anything.

The [documented create-subdomain response](https://developers.cloudflare.com/api/resources/email_sending/subresources/subdomains/methods/create/) does not include DNS records. The installer then reads `GET /zones/{zone_id}/email/sending/subdomains/{id}/dns` and creates whatever that list says is missing. If a create response does include `result.records`, those records are used instead, and only the ones missing from the zone are created. Details are in [Path B](./INSTALL-REFERENCE.md#path-b---email-dns-installer).

The mail domain must be the zone name. The command will not enable Email Routing on a parent zone, because that would change the parent's MX.

### Manual steps that remain

On a new zone that has no MX, SPF, or DMARC records, four steps stay manual:

1. Put the domain on Cloudflare and enable [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/).
2. Run `npx wrangler login`, or create the token in the table above and export `CLOUDFLARE_API_TOKEN` outside the repository.
3. Deploy the Worker, create the application token, and create at least one inbox. `dns:install` does not do those.
4. Send one disposable message from an external mailbox to an active inbox, then confirm the reply actually arrived, including the spam folder, and that SPF, DKIM, and DMARC passed. The installer prints these commands and does not send mail:

   ```bash
   node packages/cli/dist/index.js messages list --direction inbound --state unprocessed
   node packages/cli/dist/index.js messages get <message-id>
   node packages/cli/dist/index.js messages ack <message-id>
   node packages/cli/dist/index.js reply <message-id> --text "Installation test reply"
   ```

Two further steps apply only when the zone already has mail records:

5. If a non-Cloudflare MX record exists, delete it yourself and re-run. The installer will not delete it, and it will not enable Email Routing while that MX remains.
6. If the zone's SPF record must become Cloudflare's routing SPF, re-run with `--replace-existing-auth`. That updates the one existing apex SPF record in place before Email Routing is enabled. Until then the existing SPF and DMARC records stay as they are. If enable leaves two apex SPF records, remove the extra one yourself and re-run.

API scope checks, the Python `urllib` HTTP 403, migration, and MCP setup stay in the [installation reference](./INSTALL-REFERENCE.md). The dashboard fallback is [Path A](./INSTALL-REFERENCE.md#path-a---manual-dashboard). Working delivery does not complete the [Phase 0 proof matrix](./PHASE-0.md).

For an agent-assisted install, ask the agent to follow the repository's `agentpostoffice-setup` skill, run `npm run dns:install -- --mail-domain example.com --dry-run`, and show you that plan before the apply command. Never paste tokens into chat.
