# Quickstart

From nothing to a working tool call. Every command and every output below was run on 18 December 2026 against a real Camunda 7.22 engine; the outputs are copied from that run, not written from memory.

## What you need

- Node.js 20 or newer (`node --version`).
- A Camunda engine you can reach over HTTP: Camunda 7 (`/engine-rest`) or Camunda 8 (`/v2`).
- Credentials for it, unless it is open on your network.

## 1. Run the server

```bash
CAMUNDA_BASE_URL=http://localhost:8080 npx -y @ahmed-khiter/camunda-workflow-mcp@1.0.0
```

It speaks MCP over stdio, so it prints nothing and waits for a client. That silence is success; if the environment is wrong it prints one JSON line explaining exactly what is missing and keeps running. For example, with no `CAMUNDA_BASE_URL`:

```json
{"ts":"2026-12-18T00:01:28.087Z","server":"camunda-workflow-mcp","event":"config_error","message":"CAMUNDA_BASE_URL is not set.","hint":"Point it at the engine root, e.g. http://localhost:8080. The server appends /engine-rest (v7) or /v2 (v8) itself."}
```

### Required and useful variables

| Variable | Needed | Example |
| --- | --- | --- |
| `CAMUNDA_BASE_URL` | always | `http://localhost:8080` (scheme included; no `/engine-rest` or `/v2` suffix needed) |
| `CAMUNDA_VERSION` | no | `auto` (default), `7`, `8` |
| `CAMUNDA_AUTH` + credentials | if the engine is secured | `basic` with `CAMUNDA_USERNAME`/`CAMUNDA_PASSWORD`, or `oauth` with `CAMUNDA_TOKEN_URL`/`CAMUNDA_CLIENT_ID`/`CAMUNDA_CLIENT_SECRET` |
| `MCP_MODE` | no | `read-only` (default) or `read-write` |

The full table is in the [README](../README.md#configuration).

## 2. Connect a client

Pick your client from [CLIENTS.md](CLIENTS.md). The short version for Claude Code:

```bash
claude mcp add camunda \
  --env CAMUNDA_BASE_URL=http://localhost:8080 \
  --env MCP_MODE=read-write \
  -- npx -y @ahmed-khiter/camunda-workflow-mcp@1.0.0
```

## 3. First tool call

Ask the assistant:

> What Camunda am I connected to?

It calls `camunda_server_info`. Against a Camunda 7.22 engine the answer was:

```json
{
  "ok": true,
  "version": "7",
  "engineVersion": "7.22.0",
  "baseUrl": "http://localhost:8090",
  "authMode": "none",
  "mode": "read-write",
  "capabilities": { "businessId": "businessKey", "history": true, "tenants": true, "batchOperations": false, "incidentRetry": true, "deploymentList": true, "notes": [] }
}
```

Then:

> What processes are deployed?

It calls `camunda_list_process_definitions`, which returns the catalogue with `processId` and `definitionKey` — the two ids everything else uses.

## 4. A full worked example

This is the flow that was run end to end. The process: an order is received, reviewed by a human, charged by a worker.

### Generate the BPMN

`camunda_build_bpmn` with:

```json
{
  "processId": "order-approval",
  "name": "Order approval",
  "elements": [
    { "id": "start", "type": "startEvent", "name": "Order received" },
    { "id": "review", "type": "userTask", "name": "Review order", "assignee": "demo" },
    { "id": "charge", "type": "serviceTask", "name": "Charge card", "jobType": "charge-card" },
    { "id": "end", "type": "endEvent", "name": "Done" }
  ],
  "flows": [
    { "from": "start", "to": "review" },
    { "from": "review", "to": "charge" },
    { "from": "charge", "to": "end" }
  ]
}
```

Result: `valid: true`, `issues: []`, and BPMN XML that carries `camunda:historyTimeToLive="180"` and `camunda:type="external" camunda:topic="charge-card"`. Nothing is deployed.

### Deploy it

Call `camunda_deploy_process` with `{"source":{"kind":"spec","spec":{...}}}` and no `apply` field. That is a preview: it validates, returns the XML and a `previewHash`, and changes nothing. Call it again with the same arguments plus:

```json
{ "apply": "execute", "expectedHash": "<the previewHash from the previous call>" }
```

Result from the run:

```json
{ "ok": true, "applied": true, "deploymentId": "bb6e2ae0-fa6b-11f1-af45-62ec234587e5", "definitions": [{ "processId": "order-approval", "version": 1 }] }
```

A wrong or stale hash returns `GUARD_MISMATCH` and deploys nothing.

### Start an instance with a business reference

`camunda_start_instance`, preview then execute:

```json
{ "processId": "order-approval", "businessId": "ORDER-1001", "variables": { "amount": 250, "customer": "acme" } }
```

The business reference is any string — an order number, a ticket, a place name. It is stored as given.

### Diagnose it

`camunda_diagnose_instance` with `{"businessId": "ORDER-1001"}`. From the run:

```json
{
  "ok": true,
  "total": 1,
  "instances": [{
    "instanceKey": "c7f76573-fa6b-11f1-af45-62ec234587e5",
    "businessId": "ORDER-1001",
    "state": "active",
    "current": { "activityId": "review", "activityType": "userTask" },
    "variables": [{ "name": "amount", "value": 250, "type": "Integer" }, { "name": "customer", "value": "acme", "type": "String" }],
    "userTasks": [{ "name": "Review order", "assignee": "demo" }],
    "incidents": [],
    "summary": "Instance c7f76573-… (ORDER-1001) of order-approval is active at \"Review order\". 1 open user task waiting on a human."
  }]
}
```

That single call answers "where is it, what does it hold, what is broken, who is it waiting on".

## 5. When something goes wrong

| What you see | What it means |
| --- | --- |
| `config_error` on stderr, tools still answer | A setting is missing. The message names it. |
| `AUTH_FAILED` | The engine understood the request and rejected the identity. Check `CAMUNDA_AUTH` and its credentials. |
| `NOT_FOUND` | The id does not exist on this engine. List first (`camunda_list_process_definitions`, `camunda_list_instances`) instead of reusing an id. |
| `VERSION_UNSUPPORTED` | The tool exists but this engine cannot do it — for example `camunda_list_deployments` on Camunda 8, which has no deployment list in `/v2`. |
| `GUARD_MISMATCH` | The `expectedHash` does not match the arguments. Preview again with the exact arguments you intend to apply. |
| `UPSTREAM_ERROR` with "HTML page" | `CAMUNDA_BASE_URL` points at a web front-end, not the REST API. |

## Verifying the published package

```bash
node scripts/verify-npx.mjs
```

It installs the published package from the registry, starts it, and calls `camunda_server_info` over MCP. Point `CAMUNDA_BASE_URL` at a live engine first.
