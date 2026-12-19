# 14 tools

Generated from `docs/tool-contract.json`, which is emitted by the running server.
Do not edit by hand: change the tool, then re-run the two commands at the top of `docs/generate-tools.mjs`.

Read tools are registered in every mode. Write tools appear only when `MCP_MODE=read-write`;
this reference lists all of them and marks which are writes.

| Tool | Kind | What it does |
| --- | --- | --- |
| [`camunda_server_info`](#camunda-server-info) | read | Report which Camunda engine this server is connected to before you use any other tool. |
| [`camunda_list_process_definitions`](#camunda-list-process-definitions) | read | List deployed process definitions — the catalogue of what can be started. |
| [`camunda_get_process_definition`](#camunda-get-process-definition) | read | Read one process definition's metadata: name, version, version tag, deployment, resource name, tenant, history TTL, and optionally the BPMN XML or a flat element list. |
| [`camunda_list_instances`](#camunda-list-instances) | read | Find process instances. |
| [`camunda_diagnose_instance`](#camunda-diagnose-instance) | read | The main diagnostic tool: explain where one process instance is and why. |
| [`camunda_list_incidents`](#camunda-list-incidents) | read | List open (or resolved) incidents across instances — use this to answer 'what is broken right now', not to explain one instance. |
| [`camunda_list_user_tasks`](#camunda-list-user-tasks) | read | List human tasks. |
| [`camunda_get_variables`](#camunda-get-variables) | read | Read the variables of one instance (or one scope inside it). |
| [`camunda_list_deployments`](#camunda-list-deployments) | read | List recent deployments with the definitions each one created. |
| [`camunda_build_bpmn`](#camunda-build-bpmn) | read | Build BPMN 2.0 XML from a structured process description and validate it. |
| [`camunda_deploy_process`](#camunda-deploy-process) | write | Generate and deploy a process in one call: give it a spec (the same shape camunda_build_bpmn takes) or a bpmnXml string, and it validates, deploys, and returns the deployment id plus the deployed definition keys. |
| [`camunda_start_instance`](#camunda-start-instance) | write | Start a process instance and return its instanceKey. |
| [`camunda_resolve_incidents`](#camunda-resolve-incidents) | write | Resolve incidents by retrying the failed job or by cancelling the instance. |
| [`camunda_cancel_instance`](#camunda-cancel-instance) | write | Cancel one running instance with a reason. |

## `camunda_server_info`

**Which Camunda is this?** · read

Report which Camunda engine this server is connected to before you use any other tool. Returns the resolved major version (7 or 8), the engine version string, the base URL, the auth mode, and a capabilities object saying which features this engine actually supports (native business id, history, tenants, batch operations, incident retry). Call this first when you do not already know the version, and again if another tool returns VERSION_UNSUPPORTED.

_No parameters._

## `camunda_list_process_definitions`

**List deployed processes** · read

List deployed process definitions — the catalogue of what can be started. Use this to turn a human process name into a processId or definitionKey; never guess ids. By default only the latest version of each process is returned. This tool never returns instances; to see running work use camunda_list_instances or camunda_diagnose_instance.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `processId` | `string` | no | Exact BPMN process id, e.g. 'order-approval'. |
| `nameContains` | `string` | no | Case-insensitive substring of the definition name, e.g. 'order'. |
| `latestOnly` | `boolean` | no | Return only the newest version of each process. Default true. |
| `includeSuspended` | `boolean` | no | Include suspended definitions. Default false. |
| `limit` | `integer` | no | Page size. Defaults to the server's configured page size, hard cap 100. |
| `offset` | `integer` | no | Number of rows to skip. Use with a truncated response's nextOffset. |
| `sort` | `"version_desc" | "name_asc" | "deployed_desc"` | no | Default version_desc. One of: `version_desc`, `name_asc`, `deployed_desc`. |

## `camunda_get_process_definition`

**Read one process definition** · read

Read one process definition's metadata: name, version, version tag, deployment, resource name, tenant, history TTL, and optionally the BPMN XML or a flat element list. Use includeElements when you need to know which activity ids exist before diagnosing an instance; use includeBpmn when you need the source XML (for example to change and redeploy it). Requires either definitionKey or processId.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `definitionKey` | `string` | no | The unique handle of one deployed version (v7 processDefinition.id, v8 processDefinitionKey). |
| `processId` | `string` | no | The BPMN process id; combine with version. |
| `version` | `integer | string` | no | Only with processId. Default latest. |
| `includeBpmn` | `boolean` | no | Include the BPMN 2.0 XML. Default false. |
| `includeElements` | `boolean` | no | Include a flat list of elements with ids, names and types. Default false. |

## `camunda_list_instances`

**Find process instances** · read

Find process instances. Use businessId when the user refers to a business reference (an order number, a ticket, a case, a place name — any string the process was started with); it is matched exactly and no format is assumed. Use processId + state to sweep a whole process. Returns one summary row per instance, not the details — to understand why one instance is stuck, follow with camunda_diagnose_instance.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `businessId` | `string` | no | Exact business reference. Any string; do not reformat or trim it beyond what the user gave. |
| `processId` | `string` | no | BPMN process id. |
| `definitionKey` | `string` | no | One specific deployed version. |
| `state` | `"active" | "completed" | "terminated" | "incident" | "any"` | no | Default active. One of: `active`, `completed`, `terminated`, `incident`, `any`. |
| `startedAfter` | `string` | no | ISO-8601 timestamp. |
| `startedBefore` | `string` | no | ISO-8601 timestamp. |
| `variables` | `object[]` | no | Exact variable matches, AND-ed together. Values are compared as strings. |
| `limit` | `integer` | no | Page size. Defaults to the server's configured page size, hard cap 100. |
| `offset` | `integer` | no | Number of rows to skip. Use with a truncated response's nextOffset. |
| `sort` | `"started_desc" | "started_asc"` | no | Default started_desc. One of: `started_desc`, `started_asc`. |

## `camunda_diagnose_instance`

**Diagnose one instance** · read

The main diagnostic tool: explain where one process instance is and why. Accepts a businessId or an instanceKey. Returns the instance state, the activity it is sitting on now (all of them if several tokens are active), its variables, its open incidents with the error message and the failing activity, its open user tasks with assignee and candidate groups, and a one-sentence summary you can quote to a human. If a businessId matches more than one instance, every match is returned with ambiguous: true — pick one and call again with its instanceKey. Makes several upstream calls; call it once per instance rather than in a loop over many instances.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `businessId` | `string` | no | Exact business reference as stored on the instance. Any string, no assumed format. |
| `instanceKey` | `string` | no | The instance key/id. |
| `definitionKey` | `string` | no | Narrow a businessId search to one deployed version. |
| `includeVariables` | `boolean` | no | Default true. |
| `variableNames` | `string[]` | no | Whitelist of variable names. Strongly recommended for wide instances. |
| `includeHistory` | `boolean` | no | Include the audit trail. Default false. |
| `includeUserTasks` | `boolean` | no | Default true. |
| `includeIncidents` | `boolean` | no | Default true. |
| `maxIncidents` | `integer` | no | Default 20. |
| `maxTasks` | `integer` | no | Default 20. |

## `camunda_list_incidents`

**List incidents** · read

List open (or resolved) incidents across instances — use this to answer 'what is broken right now', not to explain one instance. Each row names the failing activity, the error message, the job, and the instance it belongs to. For one instance use camunda_diagnose_instance instead.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `processId` | `string` | no |  |
| `definitionKey` | `string` | no |  |
| `instanceKey` | `string` | no |  |
| `businessId` | `string` | no | Exact business reference; resolved to instances first. |
| `errorType` | `string` | no | Engine-specific incident type, e.g. failedJob on Camunda 7 or UNHANDLED_ERROR_EVENT on Camunda 8. Default any. |
| `state` | `"open" | "resolved" | "any"` | no | Default open. One of: `open`, `resolved`, `any`. |
| `since` | `string` | no | ISO-8601 timestamp. |
| `limit` | `integer` | no | Page size. Defaults to the server's configured page size, hard cap 100. |
| `offset` | `integer` | no | Number of rows to skip. Use with a truncated response's nextOffset. |

## `camunda_list_user_tasks`

**List user tasks** · read

List human tasks. Filter by instance, process, assignee, or candidate group. Use it for 'what is waiting on people', and use camunda_diagnose_instance when you need one instance's whole picture.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `instanceKey` | `string` | no |  |
| `processId` | `string` | no |  |
| `definitionKey` | `string` | no |  |
| `assignee` | `string` | no |  |
| `candidateGroup` | `string` | no |  |
| `unassigned` | `boolean` | no | Only tasks with no assignee. Default false. |
| `nameContains` | `string` | no |  |
| `dueBefore` | `string` | no | ISO-8601 timestamp. |
| `limit` | `integer` | no | Page size. Defaults to the server's configured page size, hard cap 100. |
| `offset` | `integer` | no | Number of rows to skip. Use with a truncated response's nextOffset. |
| `sort` | `"created_desc" | "due_asc"` | no | Default created_desc. One of: `created_desc`, `due_asc`. |

## `camunda_get_variables`

**Read instance variables** · read

Read the variables of one instance (or one scope inside it). Values are returned as stored, with their type. Large values are truncated unless includeLarge is set — check truncated before relying on a value. Read-only and safe to call repeatedly.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `instanceKey` | `string` | yes | The instance key/id. |
| `scopeKey` | `string` | no | Read one element's local scope instead of the instance root. |
| `names` | `string[]` | no | Whitelist of variable names. |
| `nameContains` | `string` | no | Substring filter on the variable name. |
| `includeLarge` | `boolean` | no | Return full values instead of truncating at 2000 characters. Default false. |

## `camunda_list_deployments`

**List deployments** · read

List recent deployments with the definitions each one created. Use it to confirm what is actually live after a deploy, or to find who deployed a broken version and when. For the catalogue of startable processes use camunda_list_process_definitions. Camunda 8 has no deployment list endpoint in its /v2 API and answers VERSION_UNSUPPORTED — use the process definition list there.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `processId` | `string` | no | Only deployments that created this process. |
| `since` | `string` | no | ISO-8601 timestamp; only deployments at or after it. |
| `limit` | `integer` | no | Page size. Defaults to the server's configured page size, hard cap 100. |
| `offset` | `integer` | no | Number of rows to skip. Use with a truncated response's nextOffset. |

## `camunda_build_bpmn`

**Generate and validate BPMN** · read

Build BPMN 2.0 XML from a structured process description and validate it. Nothing is deployed and no id is created — this is the safe way to see the XML first. Describe the process as a list of elements and the flows between them; do not write XML by hand. The output is version-correct: Camunda 7 gets camunda: attributes, an external-task service task and camunda:historyTimeToLive (required at deploy time); Camunda 8 gets zeebe: task definitions and assignment. Diagram layout is included so the file opens in Modeler/Cockpit. valid:false lists every problem with the element id that caused it — fix and call again.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `processId` | `string` | yes | BPMN process id, e.g. 'order-approval'. |
| `name` | `string` | yes | Human name, e.g. 'Order approval'. |
| `documentation` | `string` | no |  |
| `elements` | `object[]` | yes | The steps. Describe the process as elements, never as XML. |
| `flows` | `object[]` | yes | Connections between elements. |

## `camunda_deploy_process`

**Generate and deploy a process** · write

Generate and deploy a process in one call: give it a spec (the same shape camunda_build_bpmn takes) or a bpmnXml string, and it validates, deploys, and returns the deployment id plus the deployed definition keys. Defaults to apply:"preview", which validates and returns the XML summary and a previewHash without deploying; call again with apply:"execute" and that expectedHash to deploy. Deploying creates a new definition version — it never replaces one, and this server cannot undo it.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `source` | `object | object` | yes | Either a structured spec or ready BPMN XML. |
| `deploymentName` | `string` | no |  |
| `tenantId` | `string` | no | Camunda 7 tenant id. Ignored on Camunda 8 unless multi-tenancy is on. |
| `duplicateFiltering` | `boolean` | no | Camunda 7 only: skip deployment if the same resource is unchanged. Default true. |
| `apply` | `"preview" | "execute"` | no | Default "preview": nothing is changed and you get a previewHash. Pass "execute" with that exact hash to apply. One of: `preview`, `execute`. |
| `expectedHash` | `string` | no | Required when apply is "execute": the previewHash from the matching preview call. |

> Write tool. It defaults to `apply: "preview"` and only changes anything when called with `apply: "execute"` and the `expectedHash` from that preview. Every attempt is written to the audit log.

## `camunda_start_instance`

**Start a process instance** · write

Start a process instance and return its instanceKey. Use processId (with an optional version, default latest) or an exact definitionKey. Pass businessId whenever the caller has a business reference — any string, no format is assumed; it is what makes the instance findable later by camunda_diagnose_instance. Variables are typed explicitly. Preview first: apply:"preview" returns the resolved definition, the variables and a previewHash without starting anything.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `processId` | `string` | no | BPMN process id; the latest version is used unless version is given. |
| `definitionKey` | `string` | no | One exact deployed version; mutually exclusive with processId. |
| `version` | `integer | string` | no |  |
| `businessId` | `string` | no | Business reference stored with the instance. Free-form string. |
| `variables` | `object` | no | Variables as a plain object: {"amount": 250, "customer": "acme"}. |
| `tenantId` | `string` | no |  |
| `apply` | `"preview" | "execute"` | no | Default "preview": nothing is changed and you get a previewHash. Pass "execute" with that exact hash to apply. One of: `preview`, `execute`. |
| `expectedHash` | `string` | no | Required when apply is "execute": the previewHash from the matching preview call. |

> Write tool. It defaults to `apply: "preview"` and only changes anything when called with `apply: "execute"` and the `expectedHash` from that preview. Every attempt is written to the audit log.

## `camunda_resolve_incidents`

**Resolve incidents** · write

Resolve incidents by retrying the failed job or by cancelling the instance. strategy:"retry" raises the job's retries and lets the engine continue — use it when the cause is fixed (worker redeployed, external system back). strategy:"cancel" cancels the instance and is irreversible. Works on one incident or every open incident of one instance. Always preview first.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `incidentKey` | `string` | no | Resolve only this incident. |
| `instanceKey` | `string` | no | Resolve every open incident of this instance. |
| `strategy` | `"retry" | "cancel"` | yes | retry is safe-ish and reversible by the engine; cancel is irreversible. One of: `retry`, `cancel`. |
| `retries` | `integer` | no | With retry: how many retries to grant. Camunda 7 default 3, Camunda 8 default 1. |
| `apply` | `"preview" | "execute"` | no | Default "preview": nothing is changed and you get a previewHash. Pass "execute" with that exact hash to apply. One of: `preview`, `execute`. |
| `expectedHash` | `string` | no | Required when apply is "execute": the previewHash from the matching preview call. |

> Write tool. It defaults to `apply: "preview"` and only changes anything when called with `apply: "execute"` and the `expectedHash` from that preview. Every attempt is written to the audit log.

## `camunda_cancel_instance`

**Cancel a process instance** · write

Cancel one running instance with a reason. Irreversible. Requires apply:"execute" with the hash from a prior preview. If you are cancelling because of a failed job, camunda_resolve_incidents with strategy:"cancel" is the narrower tool.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `instanceKey` | `string` | yes | The instance key/id to cancel. |
| `reason` | `string` | no | Stored as the delete reason and visible in history. |
| `apply` | `"preview" | "execute"` | no | Default "preview": nothing is changed and you get a previewHash. Pass "execute" with that exact hash to apply. One of: `preview`, `execute`. |
| `expectedHash` | `string` | no | Required when apply is "execute": the previewHash from the matching preview call. |

> Write tool. It defaults to `apply: "preview"` and only changes anything when called with `apply: "execute"` and the `expectedHash` from that preview. Every attempt is written to the audit log.

