/**
 * Live check against a real Camunda engine, through the MCP protocol.
 *
 *   CAMUNDA_BASE_URL=http://localhost:8090 node scripts/live-check.mjs
 *
 * Everything here goes through the same path a model would use: the server is
 * spawned as a child process and spoken to over stdio, so a tool that works in
 * this script works in Claude.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const baseUrl = process.env.CAMUNDA_BASE_URL ?? "http://localhost:8090";
const results = [];

function record(name, passed, detail) {
  results.push({ name, passed, detail });
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function connect(mode) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: {
      ...process.env,
      CAMUNDA_BASE_URL: baseUrl,
      CAMUNDA_VERSION: "auto",
      MCP_MODE: mode,
      MCP_AUDIT_LOG: "false",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "camunda-live-check", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

async function call(client, name, args = {}) {
  const response = await client.callTool({ name, arguments: args });
  const text = response.content?.find((part) => part.type === "text")?.text ?? "{}";
  return { isError: response.isError === true, body: JSON.parse(text) };
}

const client = await connect("read-write");

const listed = await client.listTools();
const names = listed.tools.map((tool) => tool.name);
record("tools are registered", names.length === 14, `${names.length} tools: ${names.join(", ")}`);
record(
  "every tool has a description long enough to choose it",
  listed.tools.every((tool) => (tool.description ?? "").length > 80),
  `shortest ${Math.min(...listed.tools.map((tool) => (tool.description ?? "").length))} chars`,
);
record(
  "every tool declares an input schema",
  listed.tools.every((tool) => tool.inputSchema !== undefined),
  `${listed.tools.filter((tool) => tool.inputSchema === undefined).length} missing`,
);

const info = await call(client, "camunda_server_info");
record("server_info resolves the engine", info.body.ok && (info.body.version === "7" || info.body.version === "8"), `version=${info.body.version} engine=${info.body.engineVersion}`);

const spec = {
  processId: "order-approval",
  name: "Order approval",
  elements: [
    { id: "start", type: "startEvent", name: "Order received" },
    { id: "review", type: "userTask", name: "Review order", assignee: "demo" },
    { id: "charge", type: "serviceTask", name: "Charge card", jobType: "charge-card" },
    { id: "end", type: "endEvent", name: "Done" },
  ],
  flows: [
    { from: "start", to: "review" },
    { from: "review", to: "charge" },
    { from: "charge", to: "end" },
  ],
};

const built = await call(client, "camunda_build_bpmn", spec);
record("build_bpmn generates valid XML", built.body.ok && built.body.valid === true, `${built.body.issues?.length ?? 0} issues`);
record(
  "generated XML carries the version-correct bits",
  info.body.version === "7" ? built.body.bpmnXml.includes('camunda:historyTimeToLive="180"') && built.body.bpmnXml.includes('camunda:type="external"') : built.body.bpmnXml.includes("<zeebe:taskDefinition"),
  info.body.version === "7" ? "camunda:historyTimeToLive + external topic" : "zeebe:taskDefinition",
);

const invalid = await call(client, "camunda_build_bpmn", {
  processId: "broken",
  name: "Broken",
  elements: [{ id: "start", type: "startEvent" }, { id: "task", type: "serviceTask", name: "No job type" }],
  flows: [{ from: "start", to: "task" }],
});
record(
  "invalid specs are refused with element-level issues",
  invalid.body.valid === false && invalid.body.issues.some((issue) => issue.code === "SERVICE_TASK_WITHOUT_JOBTYPE" || issue.code === "SERVICE_TASK_WITHOUT_JOB_TYPE"),
  `${invalid.body.issues?.length} issues`,
);

const preview = await call(client, "camunda_deploy_process", { source: { kind: "spec", spec } });
record("deploy previews without deploying", preview.body.ok && preview.body.applied === false && typeof preview.body.previewHash === "string", `hash ${preview.body.previewHash?.slice(0, 8)}…`);

const badHash = await call(client, "camunda_deploy_process", { source: { kind: "spec", spec }, apply: "execute", expectedHash: "deadbeef" });
record("a wrong hash is refused", badHash.isError === true && badHash.body.error?.code === "GUARD_MISMATCH", badHash.body.error?.code);

const deployed = await call(client, "camunda_deploy_process", { source: { kind: "spec", spec }, apply: "execute", expectedHash: preview.body.previewHash });
record("deploy executes and returns a deployment id", deployed.body.ok && deployed.body.applied === true && Boolean(deployed.body.deploymentId), `deployment=${deployed.body.deploymentId} definitions=${deployed.body.definitions?.length}`);

// Unique per run: a leftover instance from an earlier run must not make an
// assertion about "exactly one match" pass or fail for the wrong reason.
const businessId = `ORDER-${Date.now()}`;
const startPreview = await call(client, "camunda_start_instance", { processId: "order-approval", businessId, variables: { amount: 250, customer: "acme" } });
record("start previews without starting", startPreview.body.ok && startPreview.body.applied === false, startPreview.body.resolvedDefinition?.version !== undefined ? `resolved v${startPreview.body.resolvedDefinition.version}` : "");

const started = await call(client, "camunda_start_instance", { processId: "order-approval", businessId, variables: { amount: 250, customer: "acme" }, apply: "execute", expectedHash: startPreview.body.previewHash });
record("start executes and returns an instance key", started.body.ok && started.body.applied === true && Boolean(started.body.instanceKey), `instance=${started.body.instanceKey}`);

const diagnosis = await call(client, "camunda_diagnose_instance", { businessId });
const instance = diagnosis.body.instances?.[0];
record("diagnosis finds the instance by business id", diagnosis.body.ok && diagnosis.body.total === 1, `${diagnosis.body.total} match(es)`);
record("diagnosis reports where the token is", instance?.current?.activityId === "review", `current=${instance?.current?.activityId} (${instance?.current?.activityType})`);
record("diagnosis returns the variables", instance?.variables?.some((variable) => variable.name === "amount"), `${instance?.variables?.length} variables`);
record("diagnosis returns a quotable summary", typeof instance?.summary === "string" && instance.summary.length > 20, instance?.summary);
record("diagnosis reports the open user task", instance?.userTasks?.[0]?.assignee === "demo", `assignee=${instance?.userTasks?.[0]?.assignee}`);

const tasks = await call(client, "camunda_list_user_tasks", { instanceKey: started.body.instanceKey });
record("user task list finds the task", tasks.body.ok && tasks.body.tasks?.length === 1, `${tasks.body.tasks?.length} task(s)`);

const definitions = await call(client, "camunda_list_process_definitions", { processId: "order-approval" });
record("definition list finds the deployed process", definitions.body.ok && definitions.body.definitions?.length >= 1, `${definitions.body.definitions?.length} definition(s)`);

const withXml = await call(client, "camunda_get_process_definition", { processId: "order-approval", includeElements: true });
record("definition detail extracts elements", withXml.body.ok && withXml.body.elements?.some((element) => element.elementId === "review"), `${withXml.body.elements?.length} elements`);

const variables = await call(client, "camunda_get_variables", { instanceKey: started.body.instanceKey });
record("variables tool reads the instance scope", variables.body.ok && variables.body.variables?.some((variable) => variable.name === "customer"), `${variables.body.variables?.length} variables`);

const incidents = await call(client, "camunda_list_incidents", { instanceKey: started.body.instanceKey });
record("incident list answers (empty is a valid answer)", incidents.body.ok === true, `${incidents.body.incidents?.length ?? 0} incident(s)`);

const cancelPreview = await call(client, "camunda_cancel_instance", { instanceKey: started.body.instanceKey, reason: "live check cleanup" });
record("cancel previews", cancelPreview.body.ok && cancelPreview.body.applied === false, "");
const cancelled = await call(client, "camunda_cancel_instance", { instanceKey: started.body.instanceKey, reason: "live check cleanup", apply: "execute", expectedHash: cancelPreview.body.previewHash });
record("cancel executes", cancelled.body.ok && cancelled.body.applied === true, cancelled.body.state);

// The instance is now finished. These four checks are the review's P0 cases,
// run against the real engine rather than a stub.
const finishedAny = await call(client, "camunda_list_instances", { businessId, state: "any" });
record(
  'list_instances state:"any" still finds a finished instance',
  finishedAny.body.ok === true && finishedAny.body.total === 1 && finishedAny.body.instances?.[0]?.instanceKey === started.body.instanceKey,
  `${finishedAny.body.total} match(es), state=${finishedAny.body.instances?.[0]?.state}`,
);

const finishedOnly = await call(client, "camunda_list_instances", { businessId, state: "terminated" });
record(
  "list_instances filters finished instances by business id",
  finishedOnly.body.ok === true && finishedOnly.body.total === 1,
  `${finishedOnly.body.total} match(es)`,
);

const absent = await call(client, "camunda_list_instances", { businessId: "NOPE-999", state: "any" });
record(
  "a business id that does not exist returns nothing, not everything",
  absent.body.ok === true && absent.body.total === 0,
  `${absent.body.total} match(es)`,
);

const finishedDiagnosis = await call(client, "camunda_diagnose_instance", { businessId });
record(
  "diagnosis works on a finished instance",
  finishedDiagnosis.body.ok === true && finishedDiagnosis.body.total === 1 && finishedDiagnosis.body.instances?.[0]?.state === "terminated",
  `state=${finishedDiagnosis.body.instances?.[0]?.state}`,
);
record(
  "diagnosis on a finished instance reads history instead of the runtime API",
  finishedDiagnosis.body.instances?.[0]?.readFromHistory === true && Array.isArray(finishedDiagnosis.body.instances?.[0]?.variables),
  `variables=${finishedDiagnosis.body.instances?.[0]?.variables?.length}`,
);

// P0: a preview has to go stale when the engine state it described changes.
const guardBusinessId = `GUARD-${Date.now()}`;
const stalePreview = await call(client, "camunda_start_instance", { processId: "order-approval", businessId: guardBusinessId });
record("a start preview resolves a definition and hashes it", stalePreview.body.ok === true && typeof stalePreview.body.previewHash === "string", `v${stalePreview.body.resolvedDefinition?.version}`);

const redeployPreview = await call(client, "camunda_deploy_process", { source: { kind: "spec", spec }, duplicateFiltering: false });
const redeploy = await call(client, "camunda_deploy_process", { source: { kind: "spec", spec }, duplicateFiltering: false, apply: "execute", expectedHash: redeployPreview.body.previewHash });
record("a new version is deployed after the preview", redeploy.body.ok === true && redeploy.body.applied === true, `deployment=${redeploy.body.deploymentId}`);

const staleExecute = await call(client, "camunda_start_instance", { processId: "order-approval", businessId: guardBusinessId, apply: "execute", expectedHash: stalePreview.body.previewHash });
record(
  "a preview taken before the new version is refused, not silently started",
  staleExecute.isError === true && staleExecute.body.error?.code === "GUARD_MISMATCH",
  staleExecute.body.error?.code,
);

const freshPreview = await call(client, "camunda_start_instance", { processId: "order-approval", businessId: guardBusinessId });
record(
  "a fresh preview resolves the new version and hashes differently",
  freshPreview.body.ok === true && freshPreview.body.previewHash !== stalePreview.body.previewHash && freshPreview.body.resolvedDefinition?.version > stalePreview.body.resolvedDefinition?.version,
  `v${stalePreview.body.resolvedDefinition?.version} -> v${freshPreview.body.resolvedDefinition?.version}`,
);

const freshExecute = await call(client, "camunda_start_instance", { processId: "order-approval", businessId: guardBusinessId, apply: "execute", expectedHash: freshPreview.body.previewHash });
record("the fresh hash starts the instance", freshExecute.body.ok === true && freshExecute.body.applied === true, `instance=${freshExecute.body.instanceKey}`);
if (freshExecute.body.instanceKey) await call(client, "camunda_cancel_instance", { instanceKey: freshExecute.body.instanceKey, reason: "live check cleanup", apply: "execute", expectedHash: (await call(client, "camunda_cancel_instance", { instanceKey: freshExecute.body.instanceKey, reason: "live check cleanup" })).body.previewHash });

await client.close();

// Read-only mode must not expose the write tools at all.
const readOnly = await connect("read-only");
const readOnlyTools = (await readOnly.listTools()).tools.map((tool) => tool.name);
const writeTools = ["camunda_deploy_process", "camunda_start_instance", "camunda_resolve_incidents", "camunda_cancel_instance"];
record("read-only mode hides every write tool", writeTools.every((tool) => !readOnlyTools.includes(tool)), `${readOnlyTools.length} tools visible`);
record("read-only mode still exposes build_bpmn (no engine side effect)", readOnlyTools.includes("camunda_build_bpmn"), "");
await readOnly.close();

const failed = results.filter((result) => !result.passed);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) {
  console.log("FAILED:", failed.map((result) => result.name).join(" | "));
  process.exit(1);
}
