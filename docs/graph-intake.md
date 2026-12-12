# Read one Microsoft 365 shared Inbox

Created: 2026-12-12 · Last Updated: 2026-12-12

**Local tests only. No fixture, permission, sign-in or mail flow has been checked against a real tenant.** Microsoft Graph is the service that lets this reader fetch mail without forwarding it through Cloudflare. It cannot send replies. Ordinary messages still go to the private GitHub program repository before the host checks senders. Approved messages can reach the model and outbound mail provider. Obtain approval for that entire path.

## Before setup

1. Ask the mail administrator for a dedicated shared Inbox and an application identity. Send this request.

   > Please scope Application Mail.Read to this one shared mailbox using Exchange Online RBAC for Applications. Create the service principal pointer and a scope matching only this mailbox. Remove any unscoped mail grant in Entra ID and check for other effective grants. Run Test-ServicePrincipalAuthorization -Identity <application ID> -Resource <shared mailbox> and repeat with a different mailbox. Confirm in writing that only the first is in scope, and give us the tenant and mailbox object IDs.

   Exchange and Entra permissions add together. The Exchange test alone cannot rule out a separate Entra grant. No move, delete, send or write grant is needed ([Microsoft application RBAC](https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac)).
2. Agree on `GRAPH_START_AT` in UTC before setup. The reader checks the server's receipt time inclusively, never the sender's Date header. Keep mail in the Inbox through processing, including setup and outages. Moving it before discovery can lose it. If this mailbox cannot retain mail, stop for a decision. No recovery copy of the message is stored.
3. Use a dedicated service account and a private local directory outside every agent mount and checkout. Protect its parents and backups. Supply the [reader settings](./setup-reference.md#graph-reader) separately from the host secrets. Use an Azure VM managed identity where available. Set `GRAPH_MANAGED_IDENTITY=1` and `CONTAINER_NETWORK=restricted` **in both services** before assigning it. Restart the host, stop old containers, and verify that containers cannot reach `169.254.169.254`. Each process checks its own settings and cannot detect a missing flag in another process. Elsewhere use a registered certificate and a private PEM file with its RSA key, readable only by the reader. No application password.
4. Route only HTTPS POSTs for `/graph-intake/notifications` to the reader at `127.0.0.1:8788`. Keep the host's existing protected webhook separate. Disable request body and query logging. The reader checks each notice against its current subscription ID, tenant and secret. A notice only asks for a fresh Inbox check.

## Starting and recovering

Install dependencies with `npm ci` at the root and in `inbound/`. From the root, with the reader environment loaded, initialize an empty private directory once with `node_modules/.bin/tsx inbound/graph/main.ts --initialize`. This creates `reader.db` locally and exits. After explicit approval to register a subscription and process mail, supervise `node_modules/.bin/tsx inbound/graph/main.ts` as a separate service with that same working directory and environment. Monitor its standard error and restart on failure.

The reader asks for six days and renews with a day left. It checks for changes on startup, on notices and every minute. An expired cursor restarts the metadata scan with the original cutoff and saved identifiers. Restore lost state from backup and reconcile any gap before restarting. Never initialize over lost state. A lost subscription response or a secret change may leave an existing subscription blocking creation until it expires or an administrator removes it. Polling continues.

The private database holds the mailbox and destination settings, subscription and sync progress, message identifiers, receipt times and retry metadata. Completed IDs prevent replay. A pending ID fetches MIME again. Unavailable, changed or oversized mail (over 10 MiB) requires operator attention. A lost acknowledgement can repeat the host POST after the host forgets its in-memory duplicate history. The reader reuses the existing file check before committing. Test a restart, a missed notice, an approval and a report with synthetic mail before admitting colleagues.

Graph supplies no independent SMTP envelope or trusted sender result here. The host records `unknown` and applies its existing policy, including blocking unknown senders in the default enforcement configuration. Never weaken it to make a test pass.

The reader separates multipart delivery reports from questions. It sends only a failed message's returned Message-ID to the host's bearer-protected `/graph-intake/ndr`. A match to a retained successful outbox entry creates an unverified delivery problem in the audit log. It cannot change signed provider outcomes or trigger replies. Missing or rewritten identifiers and reports after outbox cleanup cannot be correlated. Keep monitoring the mailbox.

## Fixture sources

All examples are synthetic. The tests in `inbound/test/graph.test.ts` use a loopback Graph server. The four [shared mail examples](../inbound/fixtures/) supply MIME bytes, with the SMTP envelope domain left empty for Graph. The host tests both versions through the real approval handler.

| Example | Microsoft documentation |
|---|---|
| Creation and renewal responses, expiry | [Create](https://learn.microsoft.com/en-us/graph/api/subscription-post-subscriptions?view=graph-rest-1.0), [update](https://learn.microsoft.com/en-us/graph/api/subscription-update?view=graph-rest-1.0), [subscription lifetime](https://learn.microsoft.com/en-us/graph/change-notifications-overview) |
| Validation challenge and created message batch | [Webhook delivery](https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks) |
| Missed, reauthorization and removal batches | [Lifecycle notifications](https://learn.microsoft.com/en-us/graph/change-notifications-lifecycle-events) |
| Inbox pages, removed items, receipt timestamps and expired sync state | [Message delta](https://learn.microsoft.com/en-us/graph/api/message-delta?view=graph-rest-1.0), [paging](https://learn.microsoft.com/en-us/graph/delta-query-messages), [token expiry](https://learn.microsoft.com/en-us/graph/delta-query-overview), [immutable IDs](https://learn.microsoft.com/en-us/graph/outlook-immutable-id) |
| Raw message and returned failure report | [Get message MIME](https://learn.microsoft.com/en-us/graph/api/message-get?view=graph-rest-1.0), [Exchange reports](https://learn.microsoft.com/en-us/troubleshoot/exchange/email-delivery/ndr/non-delivery-reports-in-exchange-online). The sample report uses [RFC 3464](https://www.rfc-editor.org/rfc/rfc3464) structure. Exchange formatting remains unverified. |
| Token doubles in `src/foundry-auth.test.ts` | [VM identity](https://learn.microsoft.com/en-us/entra/identity/managed-identities-azure-resources/how-to-use-vm-token), [certificate credentials](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow) |
