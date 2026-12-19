# camunda-workflow-mcp

An MCP server for **Camunda 7 and Camunda 8** from one tool contract: read what is running, diagnose one instance by its business reference, generate BPMN from a description and deploy it.

Built for diagnosis first. Writes exist, are few, and are guarded.

## Why this exists

The open servers we evaluated cover Camunda 7 well (`deitum/camunda-mcp`), or Camunda 8's SaaS modeler (`pauloFroes/mcp-camunda-modeler`), or only run inside the Desktop Modeler (`JesseLeresche/Camunda-mcp`). None of them:

- speak to Camunda 7 and 8 through one contract chosen from configuration;
- turn a structured process description into version-correct BPMN and deploy it in one call;
- answer "where is this instance, and why is it stuck" by business reference in one tool.

## Install

No install step is needed; `npx` runs the published package:

```bash
npx -y @ahmed-khiter/camunda-workflow-mcp
```

MCP client configuration (Claude Desktop, Claude Code, Cursor, …):

```json
{
  "mcpServers": {
    "camunda": {
      "command": "npx",
      "args": ["-y", "@ahmed-khiter/camunda-workflow-mcp"],
      "env": {
        "CAMUNDA_BASE_URL": "http://localhost:8080",
        "CAMUNDA_VERSION": "auto",
        "CAMUNDA_AUTH": "basic",
        "CAMUNDA_USERNAME": "demo",
        "CAMUNDA_PASSWORD": "demo",
        "MCP_MODE": "read-only"
      }
    }
  }
}
```

## Configuration

| Variable | Required | Meaning |
| --- | --- | --- |
| `CAMUNDA_BASE_URL` | yes | Server root, e.g. `http://localhost:8080`. The server appends `/engine-rest` (v7) or `/v2` (v8) itself. Must include the scheme. |
| `CAMUNDA_VERSION` | no | `auto` (default), `7`, `8`. `auto` probes `/v2/topology` then `/engine-rest/version`. |
| `CAMUNDA_AUTH` | no | `none`, `basic`, `bearer`, `oauth`. Inferred from whichever credentials are present. |
| `CAMUNDA_USERNAME` / `CAMUNDA_PASSWORD` | basic | Basic auth, or the password grant for `oauth`. |
| `CAMUNDA_TOKEN` | bearer | A ready-made access token. |
| `CAMUNDA_TOKEN_URL`, `CAMUNDA_CLIENT_ID`, `CAMUNDA_CLIENT_SECRET`, `CAMUNDA_SCOPE`, `CAMUNDA_AUDIENCE` | oauth | Client credentials (with a secret) or password grant (without). |
| `CAMUNDA_BUSINESS_ID_VARIABLE` | no | Variable used as a business id on Camunda 8 below 8.10. Default `businessKey`. |
| `CAMUNDA_TENANT_ALLOWLIST` | no | Comma-separated tenant ids the server may touch. |
| `CAMUNDA_HISTORY_TTL_DAYS` | no | `camunda:historyTimeToLive` written into generated Camunda 7 BPMN. Default 180. |
| `NODE_EXTRA_CA_CERTS` | no | Path to a CA bundle when the engine uses a private CA. Self-signed certificates are trusted through this, never by disabling verification. |
| `MCP_MODE` | no | `read-only` (default) or `read-write`. In read-only the write tools are not registered at all. |
| `MCP_AUDIT_LOG` / `MCP_AUDIT_LOG_FILE` | no | JSONL audit line per write attempt. Default on, stderr. |
| `MCP_TIMEOUT_MS` | no | Per-request timeout. Default 30000. |
| `MCP_MAX_RESULTS` / `MCP_HARD_MAX_RESULTS` | no | Default page size (20) and the cap any caller can request (100). |

## Tools

Nine read tools are always available; five write tools appear only with `MCP_MODE=read-write`. The full schema for every tool, generated from the running server, is in [`docs/tool-contract.json`](docs/tool-contract.json).

| Tool | What it answers |
| --- | --- |
| `camunda_server_info` | Which engine is this, and what does it support? |
| `camunda_list_process_definitions` | What can be started? |
| `camunda_get_process_definition` | What is this definition, and which activity ids does it have? |
| `camunda_list_instances` | Which instances match this business reference / process / state? |
| `camunda_diagnose_instance` | Where is this instance, what does it hold, what is broken, who is it waiting on? |
| `camunda_list_incidents` | What is broken right now? |
| `camunda_list_user_tasks` | What is waiting on people? |
| `camunda_get_variables` | What does this instance hold? |
| `camunda_list_deployments` | What was deployed recently? (Camunda 7 only — see limitations) |
| `camunda_build_bpmn` | Generate and validate BPMN from a description. No engine call. |
| `camunda_deploy_process` | Generate (or take) BPMN and deploy it, returning the deployment id. |
| `camunda_start_instance` | Start an instance, with a business reference and variables. |
| `camunda_resolve_incidents` | Retry the failed job, or cancel the instance. |
| `camunda_cancel_instance` | Cancel one instance with a reason. |

### Naming, fixed at the schema level

The single biggest source of wrong answers in Camunda tooling is the id vocabulary, so it is settled here:

| Contract | Camunda 7 | Camunda 8 |
| --- | --- | --- |
| `processId` | `processDefinition.key` | `processDefinitionId` |
| `definitionKey` | `processDefinition.id` | `processDefinitionKey` |
| `instanceKey` | `processInstance.id` | `processInstanceKey` |
| `businessId` | `businessKey` | `businessId` (8.10+) |
| `taskKey` | `task.id` | `userTaskKey` |

A business id is an opaque string. It is matched exactly, never reformatted, and no format is assumed — an order number, a case reference and a place name are all equally valid.

## Write safety

- **Preview → hash → execute.** Every write defaults to `apply: "preview"`, returns a `previewHash`, and only acts when called again with `apply: "execute"` and that exact `expectedHash`. The hash covers the engine state the preview described, not just the arguments: the definition a start resolved, the instance state a cancel saw, the incident set a resolve would touch. Deploy a new version between preview and execute and the old hash is refused with `GUARD_MISMATCH` instead of silently starting the new one.
- **Read-only by default.** `MCP_MODE=read-only` does not register the write tools at all.
- **Audit log.** One JSON line per attempt (preview, applied, refused, error), with the whole entry redacted by key name (not only `target`).
- **Bounded results.** Any single tool result is capped at 400 KB: oversized lists are trimmed and the result says what was cut, so a wide instance cannot flood the caller's context.
- **No escape hatch.** There is no "call any path" tool on purpose: it would make every schema guarantee meaningless.

## How it was tested

Against real engines, through the MCP protocol (not just the handler functions):

- **Camunda 7.22.0** (`camunda-bpm-run`, H2): `node scripts/live-check.mjs` — 36 checks, all passing. Covers tool registration, generated XML shape, validation refusals, guard behaviour (including a preview that goes stale when a new version is deployed), deploy, start, diagnosis by business id, diagnosis of a *finished* instance from history, tasks, variables, incidents, `state:"any"` across runtime and history, cancel, and read-only mode.
- Unit tests: `npm test` — 70 tests across the config, guard, error mapping, BPMN generator, result caps, and request-shape contracts for both adapters.
- **Camunda 8**: not yet verified against a live cluster. The adapter targets the `/v2` Orchestration Cluster REST API and was written from Camunda's published schema (`@camunda/camunda-api-zod-schemas`); it has **not** been run against a real 8.x engine in this environment. Treat the Camunda 8 path as unverified until you run `scripts/live-check.mjs` against your cluster once.

Two Camunda 7 facts were learned by running the engine and are worth knowing:

1. Starting an instance is `POST /process-definition/key/{key}/start`. `POST /process-instance` is the *query* endpoint and rejects a start body.
2. A process without `camunda:historyTimeToLive` is refused at deploy time (ENGINE-12018). The generator writes it, default 180 days.
3. The runtime query takes `businessKey` but the history query takes `processInstanceBusinessKey`; the wrong name on the history path silently returns every finished instance.

## Limitations, stated plainly

- **Camunda 8 has no deployment list** in `/v2`; `camunda_list_deployments` returns `VERSION_UNSUPPORTED` there. Use `camunda_list_process_definitions`.
- **Camunda 8 below 8.10 has no native business id.** The server stores it in a variable (`CAMUNDA_BUSINESS_ID_VARIABLE`, default `businessKey`) and says so in `camunda_server_info.capabilities`.
- **Camunda 8 incident resolution is asynchronous**: `camunda_resolve_incidents` returns a `batchOperationKey` rather than per-incident results.
- **Camunda 7 finished instances** come from the history API; the runtime API only knows running ones. `state:"any"` queries both and merges them, and `camunda_diagnose_instance` reads a finished instance's variables, activities and incidents from `/history/*` (the runtime endpoints answer HTTP 500 there).
- **Camunda 7 ignores unknown query parameters.** A misspelled filter does not fail, it returns everything, so this server verifies the rows it gets back and raises `UPSTREAM_ERROR` rather than presenting an unfiltered page as a match.
- **Script tasks** carry an inline `script` (Camunda 7 only). On Camunda 8 inline scripts are refused at build time; use a `serviceTask` with a `jobType`.
- **No migration, modification, DMN evaluation, or resource deletion.** Out of scope by design.
- BPMN generation covers the common element set (events, tasks, gateways, subprocess, call activity, boundary events, sequence flows) with layout. It is not a full BPMN editor.

## Development

```bash
npm test              # unit tests
npm run typecheck     # tsc --noEmit
npm run build         # dist/
node scripts/live-check.mjs          # needs CAMUNDA_BASE_URL pointing at a real engine
node scripts/emit-schemas.mjs > docs/tool-contract.json
```

## License

MIT.
