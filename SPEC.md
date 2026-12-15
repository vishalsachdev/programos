# ProgramOS: Canonical Spec

> This is the contract the code in this repo implements. If you adapt the code, keep to this contract. If you build your own implementation, this is what it must do. Where the code and this file disagree, treat it as a bug and report it.

## 1. Goal

A **coordinator for a project or program team** that:

1. Receives messages from an allowlisted team over email, and optionally Telegram or web chat.
2. Runs an AI agent in a container for each message, with the team's knowledge-base repository (the "program repo") mounted.
3. Works in one mode per message: **Question** (find, cite, reply), **Status update** (extract decisions, action items and open questions; commit; summarize), or **Scheduled outreach** (a host-scheduled task such as a weekly reminder).
4. Checks the agent's replies and outbound mail at a delivery gate on the host before they are sent.
5. Writes accepted inbound messages, replies and delivery problems to an audit trail inside the program repo.
6. Works under numbered governance rules that say who may change what. Some are enforced by host code; others are instructions to the agent.

Section 11 lists where these guarantees stop in the current code. Read it before you rely on any of them.

The same contract serves an academic program, a research project, a grant team or an administrative unit. The examples in the shipped prompts come from an academic program.

## 2. Components

| Component | Where | Notes |
|-----------|-------|-------|
| Container runtime, channel registry, message router, group queue, SQLite store | `src/` | Change only when you must |
| Channel handlers: email webhook, Telegram, web chat | `src/channels/` | Each validates the sender, builds the message, and formats the reply |
| Credential proxy and model providers | `src/credential-proxy.ts`, `src/model-provider.ts` | The host's own credentials stay out of the container; the host injects them. In OAuth mode the container receives a temporary key from the exchange. With web tools off it parses every request and refuses one that would make the provider contact an outside host (section 11, "Web tools off"). `MODEL_PROVIDERS` orders the providers (`anthropic`, `foundry`; default `anthropic` only). The proxy routes each run to its provider and counts failures; after three in a row, new runs use the next provider for 30 minutes. Foundry: [`docs/illinois/model-foundry.md`](./docs/illinois/model-foundry.md) |
| Container network | `src/container-runtime.ts` (`CONTAINER_NETWORK`) | `restricted`: an internal Docker network; the container reaches the host's credential proxy and no outside host. `open`: the runtime's default network. Default: `restricted` on Docker Engine on Linux, `open` on Docker Desktop. Section 11 lists what restricted does not block |
| Delivery gate and outbox | `src/delivery-gate.ts`, `src/outbound-email*.ts`, `src/delivery-*.ts` | Agent replies and outbound mail pass the gate. Email has a durable outbox with retries; direct chat sends do not. Mail leaves through one provider, a setting: `OUTBOUND_MAIL_PROVIDER` is `resend` (the default, an HTTP API) or `smtp` (`src/outbound-email-smtp.ts`, authenticated SMTP submission over TLS). Section 11 lists what the SMTP provider does not give |
| Audit log writer | `src/audit-log.ts` | Host-side; the agent does not write the log. Entries are files in the host-owned repository until they are committed |
| Host-owned repository | `src/host-repo.ts` (`PROGRAM_HOST_REPO`, `PROGRAM_ORIGIN_URL`) | The only place the host runs git with a working tree or a credential; no container mounts it. The host commits its own writes there, takes the agent's commits out of the checkout with a fetch, checks them, and pushes to the origin from the host's settings. The container pulls from a read-only export of it. The host runs no git in the agent's checkout |
| Operator alerts | `src/admin-alert.ts` | One function for every operator alert. The route is a setting: Telegram (default), email to the operator's address, a Microsoft Teams channel through a Workflows webhook, or several |
| Scheduler and reminders | `src/task-scheduler.ts`, [`docs/reminder-registry.md`](./docs/reminder-registry.md) | Scheduled outreach, with a registry of every job |
| Routed approvals | `src/routed-approvals.ts` | A request that needs an approver is recorded by the agent and relayed by the host |
| Sender controls | `src/channels/webhook-allowlist.ts`, `src/channels/sender-quota.ts`, `src/sender-allowlist.ts` | Allowlist, per-sender caps, a separate tier for automated agents |
| Reply sensor and evaluation | `src/behaviour-sensor.ts`, `scripts/eval-*.{mjs,ts}`, [`docs/evaluation-protocol.md`](./docs/evaluation-protocol.md) | Checks replies against ground-truth files: chat replies (Telegram and web chat) by default, email replies only when `SENSOR_EMAIL_REPLIES` is on; replay and scoring tools |
| Agent runner | `container/agent-runner/` | Runs the agent inside the container, with write guards |
| Agent skills | `container/skills/` | Knowledge-base entry gate, conflict check, outreach, quality review, self-evaluation |
| Agent instructions | `groups/global/CLAUDE.md` (shared playbook) and `groups/<channel>/CLAUDE.md` | The agent's rules for each channel |
| Governance rules | [`docs/12-governance.md`](./docs/12-governance.md); the program repo's `program/kb-governance.md` | Numbered rules cited by code, prompts and tests |
| Program repository | A separate repo that you own, mounted at `/workspace/extra/<repo-name>` | The source of truth |
| Allowlist | `program/EMAIL_ALLOWLIST.md` inside the program repo | Not in this codebase |
| Extra content mounts | Optional read-only mounts for outside content stores | Patterns: [`docs/design/content-sources.md`](./docs/design/content-sources.md) |
| Program repo skeleton | [`templates/program-repo/`](./templates/program-repo/) | File names and table formats this code parses |
| Adopter guide and settings | [`AGENTS.md`](./AGENTS.md), [`config/instance.env.example`](./config/instance.env.example) | What to change for your project |
| Upstream record | [`UPSTREAM.md`](./UPSTREAM.md) | Which version of the reference deployment this code was exported from |

Design notes in [`docs/design/`](./docs/design/) describe ideas that are **not in the code**: an audit-log search index, skills proposed by pull request, and a mesh of several coordinators. Teams channels and mail polling are also not in the code.

## 3. Channel contract

A channel handler MUST do the following. Where this code does it on some channels only, the line says so.

- Accept inbound traffic. Email and web chat use a path under the single shared HTTP server (default port `3003`); bind it to loopback and put a reverse proxy in front. Telegram polls and needs no inbound route.
- Validate authenticity (signature or shared secret for webhooks, bot token for Telegram, bearer secret for web chat).
- Apply input filters before dispatch. For email: the allowlist in the program repo, matched on the address in the From header. That match does not show the message came from that address; the host records a separate sender-authentication verdict for each message (`src/email-auth.ts`; section 11 says what it proves) and, with `EMAIL_AUTH_MODE=enforce`, drops allowlisted mail the verdict does not cover. For Telegram: allowed handles. A sender who is not allowed never reaches the model. Web chat has no allowlist of people: it accepts any caller who holds the shared secret.
- Apply sender caps (turns per time window), with a lower cap for automated agents. In this code only the email handler applies caps; Telegram and web chat do not.
- Build a message with a channel-specific identifier and hand it to the orchestrator.
- Pass the reply through the shared **delivery gate** before sending. The gate extracts the intended reply block, refuses known agent scaffolding (session narration, prompt or tool markup), and accounts for delivery completeness: every intended recipient either receives the send, or the shortfall is reported loudly. A reply the gate refuses MUST NOT be sent. Refusals go to the operator. For email the reply block is required; chat accepts plain text. Knowledge-base gate results are reported by the agent and recorded by the host; the host does not verify that the gate ran.
- For email, take recipient addresses only from the allowlist or from the inbound message, never from model output alone. Web chat replies go to the session they came from. A Telegram reply goes to the chat that wrote most recently, which may not be the chat that asked (see section 11).
- Trigger audit-log writes for accepted inbound messages and replies, and for delivery events (bounces, complaints) from the outbound provider. The default outbound provider reports such events; the SMTP provider (`OUTBOUND_MAIL_PROVIDER=smtp`) does not (section 11).

Email-specific rules in the reference implementation: a blocked sender from the same institution gets one courtesy reply (tracked in memory, so a restart resets it); mail where the ProgramOS agent is only copied is filed as context with no reply; a reply to a direct request keeps the thread's audience, allowlisted addresses only. The last two need the original mail with verified headers. Without it the host may send an acknowledgement, and the reply goes to the sender alone.

## 4. Agent operating modes

Each container run works in one mode.

### Question mode (default)
- **Trigger**: any inbound that is not a status update.
- **Behavior**: search the program repo, answer with file-path citations, reply. No change to program facts. The agent may commit a new open question or an approval request.

### Status-update mode
- **Trigger**: the message carries decisions, status or new information from a sender whose allowlist row permits writes. A read-only sender's update is not recorded as fact; it is recorded as a request and routed to an approver. The access tier is applied on email by agent instruction; Telegram checks the handle only.
- **Behavior**: extract decisions, action items and open questions. Run the entry gate and the conflict check before each write. Commit one logical change at a time. Reply with a summary of what was recorded.
- **Limits**: the agent's file-editing tools are blocked on protected files, and the host checks git authorship as a second line. Shell commands are not inspected. Role and access changes are never made because a message asked.

### Scheduled outreach
- **Trigger**: a host-scheduled task listed in the reminder registry.
- **Behavior**: for the weekly action-item outreach, the host computes the audience from the allowlist and the open items. The agent composes; the host sends through the delivery gate.
- **Who may schedule**: an agent can schedule a task for its own channel group; the admin channel can schedule for any group. Every job MUST be listed in the reminder registry, and no schedule goes live without the operator's agreement.

### Routed approvals
When a sender asks for something that needs another person's approval, the agent records the request in the open-questions file. The host checks the record against what it already trusts (the approver from the sender's allowlist row, the quoted text from its own copy of the inbound mail) and sends the relay. A failed check holds the relay and tells the operator.

## 5. Program repository contract

The program repo is a separate git repository that you own. It MUST contain:

| Path | Purpose |
|------|---------|
| `CLAUDE.md` (in the program repo) | The agent's rules for this knowledge base. MUST contain the heading `## KB Write Protocol`; a host contract check looks for it. |
| `program/curriculum.md` | The core source of truth for the program or project (structure, scope, the facts that must not be wrong). The filename comes from the reference deployment. The agent may not edit it. |
| `program/EMAIL_ALLOWLIST.md` | Markdown table of authorized senders, their roles, access tier and approver. **The filename is load-bearing**: channel code reads this exact path. |
| `program/kb-governance.md` | The governance rules for this team: the numbered rules, the change protocol, a changelog. Start from [`docs/12-governance.md`](./docs/12-governance.md). |
| `discussions/DECISIONS.md` | Append-only log of decisions, written in status-update mode |
| `discussions/ACTION_ITEMS.md` | Open action items, with owners |
| `discussions/OPEN_QUESTIONS.md` | Unresolved questions, each with an added-date; also holds routed approval records |
| `docs/faq.md` | Canonical answers; re-checked when a decision touches a topic |
| `reference/DEPENDENCY_GRAPH.md` | Which files must change together when a source-of-truth file changes |
| `discussions/raw/` | The host's copy of each inbound message |
| `discussions/kb-triage/` | Sensor reports and items held for human review |
| `discussions/audit-log/` | The audit trail (§6) |
| `skills/` | Optional. Skills the team wants the agent to follow. |

Optional: `sync/` for generated snapshots of outside systems (never hand-edited), and other `program/` files your project needs. Two optional `program/` files are read by name when they exist: `program/course_names.md` (the reply sensor adds its course codes to those in `curriculum.md`; the ingestion cross-check searches it) and `program/target_profile.md` (the ingestion cross-check searches it). Both are plain prose with no required format. The template does not ship them, and the code skips a missing one.

The allowlist table has five columns with the email address in the second; approval routing and outreach ignore shorter rows. [`templates/program-repo/`](./templates/program-repo/) is a skeleton with the names and formats this code reads.

## 6. Audit log contract

The host writes one file per day, `discussions/audit-log/YYYY-MM-DD.md`, for all channels. Entries are appended; the reply sensor later updates its own annotation line in place. That line is in the entry of a chat reply (Telegram and web chat). The entry of an email reply carries it only when `SENSOR_EMAIL_REPLIES` is on; by default it has none, and no email reply is checked. The host writes and commits the file in its own repository (`src/host-repo.ts`), which the agent cannot reach, so the agent cannot change an entry before it is committed. After that the file is in the program repo like any other, and the agent can commit a change to it: "do not edit the log" is then a rule, and git history is the check. The agent sees new entries after its next pull.

- Inbound entries: channel, sender, timestamp, the message.
- Outbound entries: channel, recipients, timestamp, the reply. The fields differ by record type; read `src/audit-log.ts` for the exact lines.
- Delivery problems (bounces, complaints).

Chat entries (Telegram, web chat) keep the first 2,000 characters of each message and mark the rest as truncated. Email is kept in full: the inbound copy is its own file in the program repo, and outbound email has a separate full record.

An operator alert accepted on Telegram writes one `[ADMIN ALERT TELEGRAM]` entry with the source `admin-alert` and the alert text. A failed or incomplete send writes no success entry. Operator alerts sent by email (`ADMIN_ALERT_ROUTE` includes `email`) are logged as outbound email entries with the source `admin-alert`. An alert that was not mailed, because its route failed or because it concerned an alert mail, has no entry; it is in the host log. Operator alerts posted to Teams (`ADMIN_ALERT_ROUTE` includes `teams`) are logged as `[ADMIN ALERT TEAMS]` entries with the source `admin-alert`, the HTTP status and the text as posted; a post the workflow did not accept (no 2xx) has no entry. The workflow URL is never written to the log.

Not in the log in the current code: Telegram messages from a handle that is not allowed, messages dropped by the chat sender filter, remote-control commands, scheduled and direct chat sends, and web chat's automatic timeout reply.

The audit log is what survives when a container is destroyed, and it is what a reviewer reads.

The log and the mail copies are files in the program repo: anyone who can read that repo can read them, the code never deletes them, and git history keeps what a later commit removes. The retention settings (`RETENTION_*_DAYS`, `src/retention.ts`; default off) apply to stores on the host only and never to the log or the program repo: a log that sheds entries cannot show that nothing was removed. [`docs/data-handling.md`](./docs/data-handling.md) covers access, retention, and every outside service that message text reaches.

## 6.5. Governance

The coordinator reads mail and writes to a shared record, so its rules must hold when the model is wrong. Rules live in three places: code on the host (the agent cannot skip these), gates the agent must run with a machine log of each run, and written practice in the prompts and the program repo.

- Each rule has a number (for example `G39`: role and access changes are admin-only). Code comments, prompts and tests cite the number.
- [`docs/12-governance.md`](./docs/12-governance.md) defines each number and the failure it prevents.
- A rule changes only through the change protocol: proposed in the program repo, approved by a person with authority, changed in every place that carries it, versioned, tested.
- An implementation MAY add stricter approval, such as binding a human approval to a hash of the exact reviewed file. One pilot built this; it is not part of this code.

## 6.6. Learning loop (design only)

[`docs/design/learning-loop.md`](./docs/design/learning-loop.md) describes two mechanisms that are **not in the code**: skills proposed by pull request, and a search index over the audit log. Autonomous self-modification of prompts, channel handlers or runtime code is out of scope.

## 7. Agent instructions

`groups/global/CLAUDE.md` is the shared playbook: working directory, knowledge-base writes, commit rules, guardrails, outbound authorization, self-evaluation. Each `groups/<channel>/CLAUDE.md` adds what is specific to that channel. These files MUST:

- Name the channel and the ProgramOS agent.
- Reference the program repo path.
- Define the modes for that channel.
- For email, require the reply to be wrapped so the delivery gate can find it.
- State what the agent may not claim (for example, that it sent mail; the host sends).

A test (`src/channel-claude-sync.test.ts`) checks that the required phrases are present. Change the test with the prompts.

## 8. Customization checklist for the adopter

[`AGENTS.md`](./AGENTS.md) is the working guide. In short, before going live:

- [ ] Answer the policy question: which AI service may this team's mail reach.
- [ ] Replace the ProgramOS agent's name, the program name, the operator, the mail domains.
- [ ] Create the program repo, the allowlist and the governance file.
- [ ] Fill in `.env` from [`config/instance.env.example`](./config/instance.env.example).
- [ ] Create the chat sender allowlist before enabling a chat channel. Without the file, no chat sender can trigger the agent.
- [ ] Bind the listener to loopback; put a reverse proxy in front.
- [ ] List every scheduled job in the reminder registry.
- [ ] Adapt the academic examples, or turn the reply sensor off and say so.

## 9. Out of scope (intentionally)

- Channels for the general public or for students (a different threat model).
- Generating new content. The agent reads and cites the record; it does not invent.
- Autonomous skill creation or self-modification of runtime code.
- Grade or learning-system integration.
- Serving several programs from one instance.

Leaving out student-facing channels does not keep student information out of the record: staff mail that mentions a student is stored and sent on like any other mail, and the code has no filter for kinds of data. [`docs/data-handling.md`](./docs/data-handling.md) says where it goes and gives a conservative default for a first pilot.

## 10. Reference implementation

The code in this repo is exported from K-ai, a deployment that serves one online master's program. It has been tested in production with one program since April 2026. Its source is private because it holds the program's content. K-ai runs email and Telegram; it retired its web chat, Teams and Copilot handlers after stakeholders did not use them. The web chat code is still present here; the Teams and Copilot code is not. [`UPSTREAM.md`](./UPSTREAM.md) records the exported version.

## 11. Where the guarantees stop

The code is the source of truth. This list names the known places where a rule above holds on some paths only. Each was checked against the code on 2026-11-14 and reported to the source deployment.

| Rule | Holds for | Does not hold for |
|---|---|---|
| Person allowlist | Email, Telegram | Web chat (shared secret only). On email the allowlist is matched on the From header, which the sender writes: by itself it proves that the header names a listed address, not who sent the message |
| Sender authentication for email (`src/email-auth.ts`, `inbound/src/auth.ts`) | Each message that passes the allowlist gets one verdict in the audit log (`[EMAIL AUTH]`): `authenticated` (a mail server named in the settings reports a DMARC pass for the From domain), `unauthenticated` (such a server reported and no DMARC pass covers it; a domain with no DMARC record is in this group) or `unknown` (no server is named, or the mail platform wrote no result; a header with the platform's name that was there and could not be relied on is `unauthenticated`, so a sender cannot move a message into `unknown`). A pass counts only when the server names the From domain it checked, unless `EMAIL_AUTH_REQUIRE_FROM_DOMAIN=false`. The settings are read from the process environment and `.env` once at start; an unknown value stops the host. With `EMAIL_AUTH_MODE=enforce`, allowlisted mail that is not `authenticated` is dropped before the model, with an audit entry and no reply | The default, `EMAIL_AUTH_MODE=flag`: the verdict is recorded and the message is processed as before, so a forged From of a listed person is still answered and can still start a routed approval. A deployment with no trusted server named (the state after an upgrade): every verdict is `unknown`. Telegram and web chat. A verdict proves the domain, not the person: any sender the domain's own mail system lets write that From address passes. The results are read from `Authentication-Results` headers by position and server name, checked against the header the mail platform's own interface reports; no signature is checked by this code and no `ARC` header is read. "The platform wrote no result" rests on the platform always putting its header first: if a platform sometimes writes none, a header planted by the sender with the platform's name is the first one, and whether the platform's own interface would then report it was not checked. The reading also assumes that no line of the sender's message becomes part of the platform's header; a header the platform adds below its `Authentication-Results` line rules that out, and whether a given platform adds one was not checked (the offline check prints the header below it). `EMAIL_AUTH_TRUSTED_AUTHSERV_IDS` must name the platform the worker reads: results of which none is from a trusted server read `unauthenticated`. `EMAIL_AUTH_REQUIRE_FROM_DOMAIN=false` gives up the tie between the pass and the From address. A worker older than `platform_status` with a newer host: an empty result list reads `unauthenticated`. Never run against live mail; `inbound/scripts/check-message.ts` checks one stored message offline |
| [Graph intake](./docs/graph-intake.md) | Separate service. Inbox receipt time at or after the agreed start. Subscription notices only wake synchronization. Ordinary mail follows the existing intake checks. The host refuses open container networking when `GRAPH_MANAGED_IDENTITY=1`. | No independent sender authentication result, so the verdict is unknown. Keep mail available in the Inbox. Retries require unchanged MIME. A message that keeps failing ends after 3 tries, or after 8 counted tries or 7 days when the failure can be an outage, with one operator alert naming its Graph ID, reason and receipt time and no content. An alert route must be set. Processed IDs are forgotten after 90 days, and mail received before that line is refused. An unacknowledged POST may repeat after host deduplication expires. Both services need the identity flag. No live tenant test. |
| Sender caps | Email, within one running process | Telegram, web chat; counters reset on restart |
| Delivery gate | Agent replies, outbound mail, scheduled and direct chat sends, delivery-failure alerts, operator alerts sent by email | Notices the host sends straight to the Telegram API (`pingAdminViaTelegram`, audited on success); operator alerts posted to Teams (host text, not agent output; audited, not gated); web chat's timeout reply |
| Saved delivery state (`src/delivery-state.ts`) | A reply that is in delivery is saved in the SQLite store signed, in every configuration: with `DELIVERY_STATE_SIGNING_KEY`, else a channel secret, else a key the host creates at its first start in `~/.config/nanoclaw/delivery-state.key` (host user only; outside the project folder, and no additional mount may reach that folder). A row without a valid signature is never delivered: it is recorded as a dead letter, the operator is alerted and the message is handled again. The main group's container can read the store (a read-only mount) and cannot read any of the keys | A holder of the signing key, or of a fallback secret that is still accepted for checking, can forge state. A process that runs as the host's user can read the key file. Unsigned state left by an earlier version in a deployment that had no key and no channel secret in `.env` is dead-lettered at the first start after the upgrade, and that message is handled again. Not run on a real host |
| Operational store host-owned (`src/container-runner.ts`, `src/mount-security.ts`; added 2026-12-15) | The main group's container gets `store/` read-only. An additional mount that is the store, sits inside it or contains it is forced read-only whatever the mount allowlist says; folders are compared by device and inode, and a failed lookup counts as an overlap. The agent changes tasks and groups only through its IPC tools, which the host carries out | A process on the host. A second mount of the store that an operator makes inside an otherwise unrelated writable folder: it is not detected, so do not bind-mount `store/` into a folder an agent can write. A link planted in `store/` by an earlier version, which had the folder writable: the host's SQLite opens refuse links (`assertSafeDbPath`), and other files there are not checked. Reading the WAL-mode database from the read-only mount was not tried in a real container |
| Delivery-repair turn (`container/agent-runner/src/repair-safety.ts`, `src/container-runner.ts`; added 2026-12-15) | The runner removes every built-in tool (`tools: []`), disallows the write, shell, web and sub-agent tools by name, turns permission bypass off and loads no settings and no MCP server. The host mounts every path read-only except the IPC folder and the SDK session folder, and copies a fresh runner source for the turn | The SDK's handling of `tools: []` is taken from its type documentation (`@anthropic-ai/claude-agent-sdk` 0.3.281); no repair turn has run in a real container with this change. The repaired text still reaches the model and comes back through the delivery gate |
| Operator alert delivery | Telegram with a bot token and admin chat ID (the default route); email to the operator's address when `ADMIN_ALERT_ROUTE` includes `email` | An alert about a failed or bounced alert mail is never mailed again: with the email route alone it is logged and dropped. Alert mail uses the same provider as all other mail, so a provider outage also stops the alerts about it. The email route was tested with the provider stubbed, not against a live one. The Teams route (`teams`, added 2026-11-20, this repo's own code) posts one Adaptive Card per alert to a Workflows webhook: **not verified against a live Teams tenant**, tested with the request mocked. A 2xx means the workflow accepted the request, not that the card appeared; supports only a workflow anyone may trigger (the URL is the credential); a long alert is cut with a marker; no retry inside the route; an alert raised from inside a Teams post's own call chain is not posted to Teams (overlapping unrelated alerts are each posted). (Row added 2026-11-19; this code is this repo's own, not from the source deployment) |
| Telegram reply destination | One chat in use at a time | Two or more chats: the host keeps one reply destination, the latest chat to write. A reply prepared for one chat can be sent to another. Use Telegram for the admin's single chat only until the source fixes this |
| Durable send with retry | Email outbox (operator alert mail included); ordinary replies | Scheduled and direct chat sends |
| Outbound mail over SMTP (`OUTBOUND_MAIL_PROVIDER=smtp`; added 2026-11-20; this code is this repo's own, not from the source deployment) | The outbox, retries, stagger, delivery gate, recipient rules, audit entry, alert mail and threading headers, as for the default provider. Encrypted sessions only (`starttls` or `tls`), with certificate checks; the host does not start on any other setting | Delivery events: no bounce or complaint reaches the host, and no send is checked for a missing delivery report. With Graph intake a structured failure matching a retained send is audited as an unverified report. There is no operator alert or signed provider outcome from that report. Other intake relies on the loop check. Once the host starts sending the message body, a lost connection without a final answer counts as an unknown outcome. The host reports the failure and does not retry, even if the connection broke partway through. This can lose an incomplete message but avoids a possible duplicate. Recipients the server refuses while it accepts others are reported, not retried. Tested with a local server inside the tests only; no real mail server, and no OAuth login |
| Audit entry | Accepted inbound messages, replies, mail delivery events, operator alerts accepted on Telegram, by email or by Teams | The paths listed in section 6 |
| Recipient from allowlist or inbound mail | Normal email | The courtesy reply to a blocked colleague; the operator address added to mail for a peer agent; operator alert mail, which goes to the configured operator address only, whether or not it is on the allowlist |
| Address check in body text | Email | Chat; saved email deliveries from an older format |
| Protected files | The agent's file-editing tools; the host's push (a commit from the agent's checkout that changes a protected path is refused, whatever author it names); git authorship check on what reaches the origin another way | Shell commands in the container can still change the file in the checkout; the change stays there, unpushed, and blocks the agent's later commits until a person removes it. A container that holds its own push credential bypasses the host's check |
| Host git obeys nothing the agent can write (added 2026-11-20; this code is this repo's own) | Hooks, `core.hooksPath`, `core.fsmonitor`, `core.sshCommand`, credential helpers, URL rewriting and push addresses, filter, diff, merge and textconv drivers, aliases, pager, editor and signing programs, includes, proxies, submodule settings, a `.git` that is a file or a link, refs named like options: the host runs no git in the checkout, and its fetch out of the checkout (`git upload-pack` on the source side) runs none of them. Tested per item in `src/host-git-trust.test.ts` with git 2.43.0 | A git older than the 2024 fix that stops `upload-pack` from fetching missing objects (the host tests its own git at start and takes nothing from the checkout if the test fails). Objects that the checkout borrows from another repository on the host through `objects/info/alternates` or a link, when the agent knows their ids and the checkout owner can read them. Host file reads and writes in the checkout (`src/checkout-fs.ts`: the raw mail fallback, extracted attachment text) do not follow a link at the last path part but can be redirected by a linked folder. A bug in git's own parsing of objects. The agent's own git in the container obeys the checkout, with the container's privileges only |
| Model traffic through the proxy | The agent: by setting, and on the restricted network because the proxy is the only route out | The reply sensor (calls its provider directly from the host: `SENSOR_PROVIDER`, else the first entry of `MODEL_PROVIDERS`, with `ANTHROPIC_BASE_URL` on Anthropic; it does not fail over); remote control (a process on the host) |
| Model provider failover | New agent runs, after three failures in a row on the current provider; the change is logged and alerted | The turn that hit the failure (it fails and is retried); the reply sensor; state across a restart (in memory); a per-turn provider field in the audit log (none); a session resumed on the other provider (untested); any live Foundry endpoint (tested with fake servers only) |
| Container network restricted (`CONTAINER_NETWORK=restricted`; the default on Docker Engine on Linux; checked there with real containers on 2026-11-20) | Outside hosts by name or address, the git host, outside DNS names (seen on Docker 29; an older Docker may still answer them, and the first-start check tests it), other agent containers | **Host services that listen on all interfaces** (reachable on the network's gateway address; the webhook listener does this unless `WEBHOOK_HOST=127.0.0.1`, and the host warns at each start while it is not loopback). What the agent puts in a model request or a web search goes to the model provider. Docker Desktop (macOS, WSL): the default there is `open`, and `restricted` is not verified. To open it: `CONTAINER_NETWORK=open` |
| Cloud VM identity kept from the container (issue 111) | A managed identity switched on (`FOUNDRY_MANAGED_IDENTITY=1` or `GRAPH_MANAGED_IDENTITY=1`): the host refuses an open network. On an open network the host also asks the cloud metadata address `169.254.169.254` at each start (one request, at most one second, no proxy) and refuses to start if anything answers, so an identity ProgramOS does not use is covered too. The first-start check (`scripts/check-container-egress.ts`) fails on either network when a container reaches the address | **The restricted network is not probed at start**: only the first-start check tests it, and not at each start. A metadata service that answers slower than one second, or that the host cannot reach while containers can. Not run on a real Azure VM: whether `restricted` keeps the address out of reach there is untested |
| Web tools off (`AGENT_WEB_TOOLS` unset) | The agent's tool list. At the credential proxy, on both provider routes, whatever the container sends: a web search or web fetch tool in a `tools` list at any depth (a batch included); a remote MCP server (`mcp_servers`, `mcp_toolset`); an image or document given as a URL; the managed agents API (`/v1/agents`, `/v1/sessions`, `/v1/environments`); on a model path, a body that is not one UTF-8 JSON object; any body with a content encoding; a path not in plain form; every path except the model paths (`/v1/messages` and below, `/v1/complete`), the model list and the OAuth key exchange. A body that parsed is sent on re-serialised, so the provider reads what was checked | `Bash` with `curl` or `agent-browser` when the network is `open`. Tool types are not an allowlist: a type the proxy does not know is forwarded with one warning. Whether the provider's code execution tool can reach outside hosts was not confirmed; it is forwarded with that warning. The refused features come from the type definitions of `@anthropic-ai/sdk` 0.93.0. Run on 2026-11-20 with real agent containers against a local stand-in for the provider (API-key and OAuth mode: the SDK sent only `POST /v1/messages`); not run against a live provider. Foundry ran on 2026-12-12 only in a test container with networking off and the proxy inside it (`docs/model-providers.md`, "Hosted on Azure compatibility"), not in the agent image |
| Reply sensor (a check after the send; it never holds a reply back) | Chat replies (Telegram and web chat) that the delivery path sent. With `SENSOR_EMAIL_REPLIES=1`: also each delivered email reply, once per reply (added 2026-11-20; this code is this repo's own; tested with the provider stubbed, never against a live one) | **Email replies by default**, which is most replies where email is the main channel. In every setting: mail the agent sends with the `send_email` tool, scheduled outreach, direct chat sends, operator alerts, relays. A reply whose check was running when the host stopped keeps its `pending` line. The check runs after the reply has gone: it reports, it does not block |
| Gate results logged | What the agent reports | Proof that the gate ran |

