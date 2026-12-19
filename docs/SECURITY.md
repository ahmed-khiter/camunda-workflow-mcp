# Security model

An MCP server is a way for a language model to act on a production workflow engine. This page states exactly what this one can do, what it refuses, and what it leaves to you.

## Read-only by default

`MCP_MODE` defaults to `read-only`. In that mode the four write tools — `camunda_deploy_process`, `camunda_start_instance`, `camunda_resolve_incidents`, `camunda_cancel_instance` — are **not registered**. They do not appear in the tool list, so a model cannot choose them, and a prompt injection cannot talk the model into them. `camunda_build_bpmn` stays available because it only produces XML. With `CAMUNDA_VERSION` set it makes no network call at all; with `auto` it makes one read-only version probe, and if that probe fails the tool errors instead of guessing a version.

Setting `MCP_MODE=read-write` is an explicit act by whoever owns the client configuration.

## Preview, then hash, then execute

Every write is two calls.

1. **Preview** (the default, `apply` omitted or `"preview"`) validates the change, returns exactly what would happen, and a `previewHash` computed over the canonical change.
2. **Execute** requires `apply: "execute"` *and* `expectedHash` equal to that preview hash.

If the arguments differ from what was previewed, the call fails with `GUARD_MISMATCH` and nothing changes. That is what stops a model from previewing one thing and applying another, and what makes a stale preview harmless: after the target changes, the old hash no longer matches.

The hash covers the arguments, not the engine state — so re-running a preview after the world changed produces a different hash and forces a fresh review.

## Audit log

Every write attempt appends one JSON line — preview, applied, refused, or error — with a timestamp, the tool, the target, the hash, and the duration. Values whose key looks secret (`pass`, `secret`, `token`, `authorization`, `credential`) are replaced with `[redacted]` at any depth.

Default destination is stderr, which is the MCP-safe channel (stdout carries protocol traffic). Set `MCP_AUDIT_LOG_FILE` to also append to a file, and `MCP_AUDIT_LOG=false` to turn it off.

## Scope limits

- `CAMUNDA_TENANT_ALLOWLIST` restricts which tenants the server will touch. With multi-tenancy, this is the difference between one team's data and everyone's.
- Credentials live in the client configuration, not in the server. The server never writes them anywhere, and never returns them in a tool result.

## No escape hatch

There is deliberately no "call any engine path" tool. Several Camunda MCP servers ship one; it would hand the model an unbounded surface and make every schema guarantee on this page meaningless.

## What the server cannot do

Even in `read-write` mode:

- **Delete a deployment or a definition.** Deploying creates a new version; it never removes one.
- **Migrate or modify a running instance** (move the token, add or cancel an activity).
- **Evaluate DMN decisions.**
- **Act as a job worker** or complete user tasks on someone's behalf.
- **Change engine configuration.**

Those are not omissions to be patched later by a model; they are outside the contract.

## What it can do, and the blast radius

| Tool | Effect | Reversible |
| --- | --- | --- |
| `camunda_deploy_process` | Creates a new definition version | No — a new version stays. Deleting it needs Cockpit or the engine API. |
| `camunda_start_instance` | Starts a real instance, which may trigger real work | Only by cancelling it |
| `camunda_resolve_incidents` (`retry`) | Raises job retries; the engine continues | The engine's own retry limits still apply |
| `camunda_resolve_incidents` (`cancel`) | Cancels the instance | No |
| `camunda_cancel_instance` | Cancels the instance | No |

Everything else in the tool list is a read.

## Error hygiene

Upstream error bodies are trimmed, markup is stripped, and stack traces never reach the model. A 401 becomes `AUTH_FAILED` with a hint about credentials; a 400 becomes `VALIDATION_FAILED` with the engine's own message; an HTML response becomes `UPSTREAM_ERROR` with "the URL points at a web front-end, not the REST API". The point is that a model reading an error can act on it, and that an error never leaks more than the engine meant to say.

## Recommendations

1. Start `read-only`. Turn writes on for a specific project, not globally.
2. Point it at a non-production engine first. The quickstart flow deploys and starts real processes.
3. Use a service account with the smallest set of engine permissions that still does the job, rather than an admin account.
4. Keep the audit log on and somewhere you actually look.
5. Set `CAMUNDA_TENANT_ALLOWLIST` if the engine is multi-tenant.
