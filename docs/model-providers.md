# Claude on Microsoft Foundry (Azure) as a model provider

Status: the code path is covered by tests against local fake servers. **No request in this repo has reached a real Foundry endpoint.** Do the checklist at the end before you rely on it.

Microsoft's [Foundry](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-claude), [managed identity](https://learn.microsoft.com/en-us/entra/identity/managed-identities-azure-resources/overview), and [certificate credential](https://learn.microsoft.com/en-us/entra/identity-platform/certificate-credentials) guidance was rechecked on 2026-12-12. It documents Entra bearer tokens for this endpoint, scope `https://ai.azure.com/.default`, managed identity, and certificate-based client assertions. The linked pages remain the source for the current API shape.

Nothing on this page states any institution's policy. Whether Foundry, a hosting option or a region is approved for a given kind of data is **not verified** here. Ask the office that approves it, and write down the answer and its date.

The code supports an API key or Microsoft Entra ID. Both paths have local fake-server tests only. No request in this repo has reached a live Foundry endpoint or Entra tenant. [`illinois/model-foundry.md`](./illinois/model-foundry.md) holds one university's open questions.

## What this gives you

The agent can use two providers, in an order you set:

- `anthropic`: the Anthropic API or a Claude subscription, as before.
- `foundry`: Claude served from your own Azure subscription.

`MODEL_PROVIDERS=anthropic,foundry` makes Foundry the backup. `MODEL_PROVIDERS=foundry,anthropic` makes it the primary. `MODEL_PROVIDERS=foundry` uses it alone. With the setting absent, there is one provider, `anthropic`, and nothing on this page applies.

A backup is a second destination for your team's mail text. **Every provider in the list must be approved for your data,** not only the first.

## 1. Create the resource and the deployments

Follow Microsoft's and Anthropic's current instructions for the steps on screen; they change, and this page does not repeat them. What you need at the end:

1. A Foundry resource. Its name is `{resource}` in the endpoint `https://{resource}.services.ai.azure.com/anthropic/v1/messages`.
2. An API key for that resource, or a managed identity on the Azure VM, or an Entra service principal with a certificate or secret.
3. Three deployments:

| Deployment for | Used by | Suggested name |
|---|---|---|
| The agent | Each turn | The model ID, for example `claude-opus-5-5` |
| The gate reviewer | The `kb-gate-reviewer` subagent, before a knowledge-base write | The model ID of the model you choose |
| The reply sensor | `src/behaviour-sensor.ts`, a Haiku-class model | `claude-haiku-5-5` |

**Name each deployment by its model ID.** The request's `model` field is the deployment name, and a default deployment name equals the model ID. Two parts of the code read the name:

- The sensor chooses its request shape from the model name (`sensorRequestShape`). A deployment named `sensor-prod` gets the fallback shape, which may not suit the model behind it.
- The agent SDK resolves the aliases `opus`, `sonnet` and `haiku` through the pins below. The gate reviewer's default model is the alias `opus`.

### Hosting option and region scope

Each deployment has a hosting option. It decides what your unit can say about where data goes.

| Choice | Meaning |
|---|---|
| Hosted on Azure | Prompts are processed on Azure, and retained content is stored on Azure |
| Hosted on Anthropic | Prompts are processed by Anthropic, reached through your Azure resource |
| Region scope "Data Zone" | Inference stays in the US |

- Fable models are offered as "Hosted on Anthropic" only. If your approval depends on "Hosted on Azure", do not deploy a Fable model.
- Check the hosting option of **each** deployment. One deployment hosted on Anthropic means that call path leaves Azure.
- This page does not say which choice your institution accepts for which data. Not verified.

## 2. Check the endpoint by hand

Get approval for a live test first. For API key authentication, run this on the host before configuring ProgramOS. It sends one short message. For Entra, skip the key check and follow the identity checks in section 6 after configuration.

```
curl -sS "https://YOUR-RESOURCE.services.ai.azure.com/anthropic/v1/messages" \
  -H "api-key: $FOUNDRY_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "content-type: application/json" \
  -d '{"model":"claude-haiku-5-5","max_tokens":256,"messages":[{"role":"user","content":"Reply with OK."}]}'
```

A JSON body with a `content` list means the resource, the key and the deployment name are right. Repeat with each deployment name. The key also works in the `x-api-key` header. Foundry does not return Anthropic's rate-limit headers.

## 3. Settings

All of these go in `.env` (part 1 of `config/instance.env.example`). The key is a secret.

| Setting | Meaning |
|---|---|
| `MODEL_PROVIDERS` | Order, comma-separated: `anthropic`, `foundry`. Default `anthropic` |
| `ANTHROPIC_FOUNDRY_RESOURCE` | The resource name only. Or set the next line instead |
| `ANTHROPIC_FOUNDRY_BASE_URL` | `https://{resource}.services.ai.azure.com/anthropic`. Wins over the resource name |
| `ANTHROPIC_FOUNDRY_API_KEY` | The key. It stays on the host |
| `FOUNDRY_AUTH_MODE` | `api-key` (default) or `entra` |
| `FOUNDRY_MANAGED_IDENTITY` | `1` uses the Azure VM's managed identity. Set `FOUNDRY_ENTRA_CLIENT_ID` too for a user-assigned identity |
| `FOUNDRY_ENTRA_TENANT_ID`, `FOUNDRY_ENTRA_CLIENT_ID` | The tenant and app IDs for an Entra service principal |
| `FOUNDRY_ENTRA_CLIENT_SECRET` or `FOUNDRY_ENTRA_CLIENT_CERTIFICATE_PATH` | One service-principal credential. Keep it on the host, readable by its service user only |
| `FOUNDRY_KEY_HEADER` | `api-key` (default) or `x-api-key`. Used when the caller sent no key header, and by the sensor |
| `FOUNDRY_AGENT_MODEL` | Deployment for the agent on a Foundry run. Replaces `NANOCLAW_AGENT_MODEL` for that run |
| `FOUNDRY_GATE_MODEL` | Deployment for the gate reviewer on a Foundry run. Replaces `NANOCLAW_GATE_MODEL` for that run |
| `FOUNDRY_OPUS_MODEL`, `FOUNDRY_SONNET_MODEL`, `FOUNDRY_HAIKU_MODEL` | Deployment names for the SDK's aliases. Without them an alias resolves to an older built-in default |
| `MODEL_FAILOVER_THRESHOLD` | Failures in a row before a provider is set aside. Default 3 |
| `MODEL_FAILOVER_COOLDOWN_MS` | How long it is set aside. Default 1800000 (30 minutes) |
| `SENSOR_PROVIDER` | `anthropic` or `foundry`, for the reply sensor only. Unset: the first provider in `MODEL_PROVIDERS`, else `anthropic` |
| `SENSOR_EMAIL_REPLIES` | `1` makes the reply sensor check email replies too. Unset (default): chat replies only. It does not change where the sensor sends |

Set at least `FOUNDRY_OPUS_MODEL`, or set both `FOUNDRY_AGENT_MODEL` and `FOUNDRY_GATE_MODEL` to full deployment names. Otherwise the gate reviewer's `opus` alias is not pinned.

Use HTTPS for Foundry. Entra requires it except for loopback tests. The host requests a fresh token when less than a minute remains and allows ten seconds for a token request, including its response body.

Do not combine authentication methods. `api-key` rejects Entra settings. `entra` rejects a Foundry API key and rejects a secret plus certificate. For a certificate, give the setting a PEM file that contains its unencrypted RSA private key and matching registered certificate. Put the file outside the checkout, make it readable only by the service user, record the unit owner and a backup owner in `service-ownership.md`, and rotate it before its expiry.

A provider in `MODEL_PROVIDERS` without its settings stops the host at startup with a message that names the missing setting. It is not skipped. Listing `anthropic` requires one of `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_AUTH_TOKEN`.

### The reply sensor

The sensor is a second call path. It calls the provider directly from the host, not through the proxy, and it does not fail over. By default it checks chat replies (Telegram and web chat) only; with `SENSOR_EMAIL_REPLIES=1` it also checks each delivered email reply, and the rules below apply to those calls unchanged. It goes where the agent's first choice goes:

- Provider: `SENSOR_PROVIDER` when set; otherwise the first provider in `MODEL_PROVIDERS`; otherwise `anthropic`. With `MODEL_PROVIDERS=foundry,anthropic` the sensor uses Foundry, even though the agent may fail over to Anthropic. An unknown first name is an error, not a fallback.
- `anthropic`: `ANTHROPIC_BASE_URL` when set (its host, with a path prefix joined before `/v1/messages`, as the proxy does), else `api.anthropic.com`. The key is `ANTHROPIC_API_KEY`: a subscription token cannot call this API, so with only a token the sensor reports `no-api-key` and sends nothing.
- `foundry`: `{Foundry base URL}/v1/messages` with the configured Foundry authentication. With Entra ID the sensor gets its host-only bearer token from the same cached provider as the agent. `SENSOR_MODEL` (process environment) is then a deployment name. Incomplete Foundry settings report `no-foundry-settings`.
- When the settings for the chosen provider are missing, the sensor makes no request to any other host.
- The host logs the provider and host once (never the key or path). An API error in the log names the provider.

To keep the sensor off a destination, set `SENSOR_PROVIDER` or keep `BEHAVIOUR_SENSOR_DISABLED=1`.

## 4. How the key stays out of the container

Same rule as before: the container never holds a real credential. On a Foundry run the container gets `CLAUDE_CODE_USE_FOUNDRY=1`, the key `placeholder`, and a base URL that points at the host proxy. The proxy swaps in the real API key or a host-only Entra bearer token and forwards to Foundry. Tests check that no real credential is in the container's arguments.

When `MODEL_PROVIDERS` includes Foundry (even as a backup) or the enabled reply sensor selects `SENSOR_PROVIDER=foundry`, the host refuses to start with `FOUNDRY_MANAGED_IDENTITY=1` on an open container network. This includes Docker Desktop's default. If the enabled sensor selects Foundry, the host checks the managed identity switch even when the sensor is missing a resource name or has conflicting credentials. An open network could let a container obtain the VM's identity token from the metadata service. Set `CONTAINER_NETWORK=restricted`. This check reads the network mode. A separate check on any open network asks `169.254.169.254` at each start and refuses to start if anything answers (issue 111). Before accepting mail, verify on the actual VM that a container cannot reach `169.254.169.254`. This restriction does not apply to service principals or API keys. The host's metadata and Entra token requests reject HTTP redirects.

The per-run proxy token travels in a header and also in the base URL path (`/_t/<token>/`). The reason: it is not verified that the SDK sends its custom header in Foundry mode, and the proxy rejects a request with no token. The token is removed before the request leaves the host, and it is redacted in logs.

### Hosted on Azure compatibility

On 2026-12-12 we ran the pinned agent runner (Agent SDK 0.3.281), including its knowledge-base reviewer, through the ProgramOS credential proxy against a local stand-in. We ran with web tools off and again with them enabled. The first runs were local processes, with the compiled runner's fixed workspace and temporary paths redirected to a private test directory. The same day we repeated both runs in Docker with networking off, from a clean checkout of commit 6b7e936, on an Apple Silicon Mac with Docker Desktop 29.10.1. The SDK ships a separate native binary for each platform, so we built the image for linux/arm64 and again for linux/amd64 under emulation. In both images the request records matched the local records byte for byte, and the seven metadata tests passed. The amd64 image ran under emulation, not on an x86-64 host such as an Azure VM. No request reached a live tenant, model or website. The results show what the client requested, not which requests a deployment will accept.

We compared the incoming requests at the proxy with [Microsoft's Claude API guidance](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-claude) and [Anthropic's Foundry limits](https://platform.claude.com/docs/en/build-with-claude/claude-in-microsoft-foundry) on that date.

| Observation | Effect on a deployment hosted on Azure |
|---|---|
| Both runs made four requests, all `POST /anthropic/v1/messages?beta=true`. The reviewer made one of the four. | The Messages API is supported. No request used the unsupported Models, Batches or Managed Agents APIs. A client that separately requests the model list through the proxy will not get a supported Foundry model list. |
| The tool definitions had names and no explicit API `type`. The main requests listed Agent, Bash, DeferredToolPlaceholder, Edit, Glob, Grep, ListAgents, Read, ReportFindings, ScheduleWakeup, Skill, ToolSearch, Workflow and Write. The reviewer listed Glob, Grep and Read. | Local tools named Bash and Skill do not by themselves invoke server-side code execution or Agent Skills. No Files API request or server tool type was seen. Code execution, API Agent Skills, programmatic tool calling and the Files API would return HTTP 400 on this hosting option. |
| With `AGENT_WEB_TOOLS=1`, after ToolSearch looked up the tools, the main request also listed WebFetch and WebSearch. The probe did not execute them. | The switch makes the tools available. WebFetch needs an open container network to fetch pages. For provider-side calls Azure hosting supports only `web_search_20250305` and `web_fetch_20250910`. Later versions return HTTP 400. The proxy does not downgrade them. Keep web tools off for a first pilot. |

The following `anthropic-beta` values appeared in both runs. Neither provider page lists these header labels themselves as unsupported. A label alone does not establish that a feature was used or that a deployment accepts that beta.

- Main and reviewer shared `claude-code-20250219`, `interleaved-thinking-2025-05-14`, `context-management-2025-06-27`, `web-search-2025-03-05`, `prompt-caching-scope-2026-01-05`, `mid-conversation-system-2026-04-07`, `mid-conversation-tool-changes-2026-07-01` and `effort-2025-11-24`. The web-search header appeared even with web tools disabled.
- Only the main requests added `per-turn-control-2026-07-01`, `advanced-tool-use-2025-11-20` and `fallback-credit-2026-06-01`. Foundry does not support the server-side `fallbacks` parameter. The credit label alone is no evidence of that parameter.

#### Repeat in Docker

Use a clean checkout with no credentials. The test image builds the locked runner and proxy without the production browser or entrypoint. Each test run uses loopback only. It prints request metadata and discards prompts. The reviewer check requires the separate reviewer model and instructions. It fails if only the main session runs. A passing trace still leaves the live checks in section 6. To test the x86-64 binary on an Apple Silicon Mac, add `--platform linux/amd64` to `docker build` and to each `docker run`. `docker image rm` does not remove the build cache that the build created.

```sh
image="programos-foundry-trace-$$"
git archive HEAD | docker build -t "$image" -f container/foundry-compat.Dockerfile -
docker run --rm --network none "$image"
docker run --rm --network none "$image" --web
docker run --rm --network none --entrypoint node "$image" --test /trace/foundry-compatibility-metadata.test.mjs
docker image rm "$image"
```

## 5. How failover behaves

- The proxy counts results per provider. A network error or a 401, 403, 429 or 5xx answer is a failure. A 2xx answer to a model call (a POST to `v1/messages` or `v1/complete` itself) resets the count; a 2xx answer to anything else (the sign-in key exchange, the model list, token counting, batches) does not, because it says nothing about model calls. Other answers (a 400, for example) change nothing.
- At the threshold the provider is set aside for the cooldown. New runs use the next provider in the list. Answers that arrive during the cooldown, from runs that began before it, change nothing: a late success does not end it and a late failure does not extend it.
- After the cooldown the first provider is tried again. One failure sets it aside again at once; a 2xx restores the full threshold.
- If every provider is set aside, the first in the list is used.
- Each change is logged at warn level and sent to the operator alert chat. The text names the old provider, the new one, and the class of failure. It holds no message content.
- A 429 on a subscription counts. A rate limit can therefore move runs to Foundry, which is billed to your Azure subscription.

### Limits

- **The turn that hits the failure still fails.** The existing retry with backoff runs it again in a new container, and that run picks a provider again. So the sender waits for the backoff.
- **Breaker state is in memory.** A restart forgets it and starts on the first provider.
- **A session started on one provider and resumed on the other is untested.**
- **The audit log has no per-turn provider field.** The switch is in the host log, the run log (`Provider:` line) and the alert only.
- **Only the agent's traffic feeds the breaker.** The sensor does not, and does not switch.
- **Entra token failure counts toward failover.** The host returns a short error to the container, logs a token failure and includes `Entra token error` in the alert when switching providers, and never logs a credential. The sensor does not fail over, as before.

## 6. Verify live before relying on it

Tests here use fake servers. Use the approved credential for the selected method. Record the date and result of each.

- [ ] One real turn straight on Foundry (`MODEL_PROVIDERS=foundry`): skills load, the IPC tool server works, the write guard blocks a protected path, the gate reviewer runs on its deployment.
- [ ] One real Entra run for the selected identity method. Confirm the agent and the reply sensor both work, then force a token request failure and confirm the failover alert names `Entra token error` without a secret.
- [ ] The same turn through the proxy, with the credential only on the host: the container's environment holds `placeholder`, and the request succeeds.
- [ ] Whether the SDK sends the custom header in Foundry mode. Look at the proxy: does a request arrive with `x-nanoclaw-proxy-token`, or only with the path token?
- [ ] A session started on one provider and resumed on the other, in both directions.
- [ ] A forced failover: put a wrong primary key in `.env`, send turns until the threshold, and confirm the next run uses the backup and the operator alert arrives.
- [ ] The reply sensor with `SENSOR_PROVIDER=foundry`, and with `MODEL_PROVIDERS=foundry,...` alone: one verdict comes back and the log names Foundry. Also with `ANTHROPIC_BASE_URL` set. Tested with fake servers only.
- [ ] The reply sensor on one email reply with `SENSOR_EMAIL_REPLIES=1`: the mail arrives first, then the `[sensor: ...]` line appears in its `[OUTBOUND EMAIL]` audit entry. Tested with the provider stubbed only.
- [ ] The hosting option and region scope of each deployment, as shown in Azure on that day.
