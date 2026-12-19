/**
 * Write tools. Registered only with MCP_MODE=read-write.
 *
 * Every one of them is guarded: preview by default, execute only with the
 * hash from that preview, one audit line per attempt. `camunda_build_bpmn`
 * is the exception — it never touches an engine, so it is always available.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CamundaConfig } from "../core/config.js";
import { getAdapter } from "../adapters/index.js";
import { buildBpmn, type BuildSpec, type ElementType, type SpecElement, type SpecFlow } from "../bpmn/build.js";
import { assertWritable, evaluateGuard } from "../core/guard.js";
import { createAudit } from "../core/audit.js";
import { ok, fail } from "../core/result.js";
import { ToolError } from "../core/errors.js";

const apply = z
  .enum(["preview", "execute"])
  .optional()
  .describe('Default "preview": nothing is changed and you get a previewHash. Pass "execute" with that exact hash to apply.');
const expectedHash = z.string().optional().describe("Required when apply is \"execute\": the previewHash from the matching preview call.");

const elementSchema = z.object({
  id: z.string().describe("Unique id, referenced by flows. Letters, digits, underscore or dash."),
  type: z.enum([
    "startEvent",
    "endEvent",
    "userTask",
    "serviceTask",
    "scriptTask",
    "businessRuleTask",
    "sendTask",
    "receiveTask",
    "manualTask",
    "exclusiveGateway",
    "parallelGateway",
    "inclusiveGateway",
    "eventBasedGateway",
    "subProcess",
    "callActivity",
    "intermediateCatchEvent",
    "intermediateThrowEvent",
    "boundaryEvent",
  ]),
  name: z.string().optional(),
  assignee: z.string().optional().describe("userTask: the single user who owns it."),
  candidateGroups: z.array(z.string()).optional().describe("userTask: groups that can claim it."),
  formKey: z.string().optional().describe("userTask: form id."),
  jobType: z.string().optional().describe("serviceTask: Camunda 8 task definition type, or Camunda 7 external task topic."),
  retries: z.number().int().min(0).optional().describe("serviceTask: Camunda 8 only; ignored with a warning on Camunda 7."),
  script: z.string().optional().describe("scriptTask: the inline script body. Required on Camunda 7; Camunda 8 refuses inline scripts, so use a serviceTask there."),
  scriptFormat: z.string().optional().describe("scriptTask: script language. Default javascript."),
  calledElement: z.string().optional().describe("callActivity: the process id to call."),
  attachedTo: z.string().optional().describe("boundaryEvent: id of the activity it hangs on."),
  cancelActivity: z.boolean().optional().describe("boundaryEvent: default true."),
  eventDefinition: z
    .object({
      type: z.enum(["timer", "message", "signal", "error", "escalation", "terminate"]),
      timer: z.object({ duration: z.string().optional(), date: z.string().optional(), cycle: z.string().optional() }).optional(),
      name: z.string().optional(),
      code: z.string().optional(),
    })
    .optional(),
  documentation: z.string().optional(),
});

const flowSchema = z.object({
  id: z.string().optional(),
  from: z.string().describe("Source element id."),
  to: z.string().describe("Target element id."),
  condition: z.string().optional().describe("FEEL/expression condition, e.g. ${amount > 100} on Camunda 7."),
  name: z.string().optional(),
});

const specShape = {
  processId: z.string().describe("BPMN process id, e.g. 'order-approval'."),
  name: z.string().describe("Human name, e.g. 'Order approval'."),
  documentation: z.string().optional(),
  elements: z.array(elementSchema).describe("The steps. Describe the process as elements, never as XML."),
  flows: z.array(flowSchema).describe("Connections between elements."),
};

/**
 * CAMUNDA_TENANT_ALLOWLIST restricts which tenants this server may touch. It was
 * documented and parsed but never enforced; a tenant outside the list is now
 * refused instead of being written to.
 */
function assertTenantAllowed(config: CamundaConfig, tenantId: string | undefined): void {
  if (config.tenantAllowlist.length === 0) return;
  if (tenantId !== undefined && config.tenantAllowlist.includes(tenantId)) return;
  throw new ToolError(
    "WRITE_DISABLED",
    tenantId === undefined
      ? `This server only writes inside the tenants ${config.tenantAllowlist.join(", ")}, and no tenantId was given (which means the default tenant).`
      : `Tenant "${tenantId}" is not in CAMUNDA_TENANT_ALLOWLIST (${config.tenantAllowlist.join(", ")}).`,
    { hint: "Pass a tenantId from the allowlist, or ask the operator to widen CAMUNDA_TENANT_ALLOWLIST." },
  );
}

export function registerWriteTools(server: McpServer, config: CamundaConfig): void {
  const audit = createAudit(config);
  const adapter = () => getAdapter(config);

  // Always registered: builds and validates XML, touches nothing.
  server.registerTool(
    "camunda_build_bpmn",
    {
      title: "Generate and validate BPMN",
      description:
        "Build BPMN 2.0 XML from a structured process description and validate it. Nothing is deployed and no id is created — this is the safe way to see the XML first. Describe the process as a list of elements and the flows between them; do not write XML by hand. The output is version-correct: Camunda 7 gets camunda: attributes, an external-task service task and camunda:historyTimeToLive (required at deploy time); Camunda 8 gets zeebe: task definitions and assignment. Diagram layout is included so the file opens in Modeler/Cockpit. valid:false lists every problem with the element id that caused it — fix and call again.",
      inputSchema: specShape,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        // The version decides the XML. With CAMUNDA_VERSION set, nothing is
        // contacted. With "auto" the version is read from the engine, and if
        // that cannot be read the tool fails instead of guessing 8 and handing
        // back XML the caller's Camunda 7 engine would reject.
        let version: "7" | "8";
        if (config.version === "7" || config.version === "8") {
          version = config.version;
        } else {
          const engine = await adapter();
          version = engine.version === "7" ? "7" : "8";
        }
        const result = buildBpmn(args as BuildSpec, { version, historyTimeToLive: config.historyTimeToLive });
        return ok({
          bpmnXml: result.bpmnXml,
          processId: args.processId,
          targetVersion: version,
          valid: result.valid,
          issues: result.issues,
          elementIds: result.elementIds,
          notes: config.version === "auto" ? [`CAMUNDA_VERSION is "auto"; the version was read from the engine (${version}).`] : [],
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  if (config.mode !== "read-write") return;

  server.registerTool(
    "camunda_deploy_process",
    {
      title: "Generate and deploy a process",
      description:
        "Generate and deploy a process in one call: give it a spec (the same shape camunda_build_bpmn takes) or a bpmnXml string, and it validates, deploys, and returns the deployment id plus the deployed definition keys. Defaults to apply:\"preview\", which validates and returns the XML summary and a previewHash without deploying; call again with apply:\"execute\" and that expectedHash to deploy. Deploying creates a new definition version — it never replaces one, and this server cannot undo it.",
      inputSchema: {
        source: z
          .union([
            z.object({ kind: z.literal("spec"), spec: z.object(specShape) }),
            z.object({ kind: z.literal("bpmnXml"), bpmnXml: z.string() }),
          ])
          .describe("Either a structured spec or ready BPMN XML."),
        deploymentName: z.string().optional(),
        tenantId: z.string().optional().describe("Camunda 7 tenant id. Ignored on Camunda 8 unless multi-tenancy is on."),
        duplicateFiltering: z.boolean().optional().describe("Camunda 7 only: skip deployment if the same resource is unchanged. Default true."),
        apply,
        expectedHash,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const started = Date.now();
      try {
        assertWritable(config.mode);
        const engine = await adapter();
        const version = engine.version;

        let bpmnXml: string;
        let processId: string;
        let issues: unknown[] = [];
        if (args.source.kind === "spec") {
          const built = buildBpmn(args.source.spec as BuildSpec, { version, historyTimeToLive: config.historyTimeToLive });
          bpmnXml = built.bpmnXml;
          processId = args.source.spec.processId;
          issues = built.issues;
          if (!built.valid) {
            audit({ tool: "camunda_deploy_process", outcome: "refused", target: { processId }, error: { code: "VALIDATION_FAILED", message: "Generated BPMN is not valid" }, durationMs: Date.now() - started });
            return fail(
              new ToolError("VALIDATION_FAILED", "The generated BPMN is not valid, so nothing was deployed.", {
                hint: "Fix the issues listed in details.issues and call again.",
                details: { issues: built.issues },
              }),
            );
          }
        } else {
          bpmnXml = args.source.bpmnXml;
          if (typeof bpmnXml !== "string" || bpmnXml.trim().length === 0 || !bpmnXml.trimStart().startsWith("<")) {
            return fail(new ToolError("BAD_INPUT", "bpmnXml must be the BPMN XML document itself, starting with '<'.", { hint: "Pass the XML string, or use source.kind:\"spec\" to generate it." }));
          }
          if (Buffer.byteLength(bpmnXml) > 5_000_000) {
            return fail(new ToolError("BAD_INPUT", `bpmnXml is ${Buffer.byteLength(bpmnXml)} bytes, above the 5 MB limit for an inline model.`, { hint: "Deploy it from the engine's own file store instead of inline." }));
          }
          processId = /<([a-zA-Z0-9_]+:)?process[^>]*\sid="([^"]+)"/.exec(bpmnXml)?.[2] ?? "unknown";
        }
        assertTenantAllowed(config, args.tenantId);

        const decision = evaluateGuard({ apply: args.apply, expectedHash: args.expectedHash }, {
          kind: args.source.kind,
          processId,
          deploymentName: args.deploymentName,
          tenantId: args.tenantId,
          duplicateFiltering: args.duplicateFiltering ?? true,
          bpmnXml,
        });

        if (!decision.shouldApply) {
          audit({ tool: "camunda_deploy_process", outcome: "preview", target: { processId }, previewHash: decision.previewHash, durationMs: Date.now() - started });
          return ok({
            apply: decision.mode,
            applied: false,
            previewHash: decision.previewHash,
            processId,
            validation: { valid: issues.every((issue) => (issue as { severity?: string }).severity !== "error"), issues },
            bpmnXml,
            notes: ["Nothing was deployed. To deploy this exact process, call again with apply:\"execute\" and expectedHash:\"" + decision.previewHash + "\"."],
          });
        }

        const result = await engine.deploy({
          bpmnXml,
          fileName: `${processId}.bpmn`,
          deploymentName: args.deploymentName,
          tenantId: args.tenantId,
          duplicateFiltering: args.duplicateFiltering ?? true,
        });
        audit({ tool: "camunda_deploy_process", outcome: "applied", target: { processId, deploymentId: result.deploymentId }, previewHash: decision.previewHash, durationMs: Date.now() - started });
        return ok({
          apply: decision.mode,
          applied: true,
          previewHash: decision.previewHash,
          deploymentId: result.deploymentId,
          definitions: result.definitions,
          validation: { valid: true, issues },
          notes: result.notes,
        });
      } catch (error) {
        audit({ tool: "camunda_deploy_process", outcome: "error", error: { code: (error as ToolError).code ?? "UPSTREAM_ERROR", message: (error as Error).message }, durationMs: Date.now() - started });
        return fail(error);
      }
    },
  );

  server.registerTool(
    "camunda_start_instance",
    {
      title: "Start a process instance",
      description:
        "Start a process instance and return its instanceKey. Use processId (with an optional version, default latest) or an exact definitionKey. Pass businessId whenever the caller has a business reference — any string, no format is assumed; it is what makes the instance findable later by camunda_diagnose_instance. Variables are typed explicitly. Preview first: apply:\"preview\" returns the resolved definition, the variables and a previewHash without starting anything.",
      inputSchema: {
        processId: z.string().optional().describe("BPMN process id; the latest version is used unless version is given."),
        definitionKey: z.string().optional().describe("One exact deployed version; mutually exclusive with processId."),
        version: z.union([z.number().int(), z.literal("latest")]).optional(),
        businessId: z.string().optional().describe("Business reference stored with the instance. Free-form string."),
        variables: z.record(z.string(), z.unknown()).optional().describe("Variables as a plain object: {\"amount\": 250, \"customer\": \"acme\"}."),
        tenantId: z.string().optional(),
        apply,
        expectedHash,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const started = Date.now();
      try {
        if (!args.processId && !args.definitionKey) {
          return fail(new ToolError("BAD_INPUT", "Pass processId or definitionKey.", { hint: "Use camunda_list_process_definitions to find one." }));
        }
        assertTenantAllowed(config, args.tenantId);
        assertWritable(config.mode);
        const engine = await adapter();
        const resolved = await engine.getProcessDefinition({ definitionKey: args.definitionKey, processId: args.processId, version: args.version });
        if (!resolved) {
          return fail(new ToolError("NOT_FOUND", "No deployed process matches that processId/version.", { hint: "List definitions with camunda_list_process_definitions." }));
        }
        const resolvedDefinition = { processId: resolved.processId, definitionKey: resolved.definitionKey, version: resolved.version };

        // The hash covers the definition the engine resolved, not the request:
        // if a new version is deployed between preview and execute, the preview
        // is stale and must be refused rather than silently starting the new one.
        const decision = evaluateGuard({ apply: args.apply, expectedHash: args.expectedHash }, {
          resolvedDefinition,
          businessId: args.businessId,
          variables: args.variables,
          tenantId: args.tenantId,
        });

        if (!decision.shouldApply) {
          audit({ tool: "camunda_start_instance", outcome: "preview", target: { processId: resolved.processId, businessId: args.businessId }, previewHash: decision.previewHash, durationMs: Date.now() - started });
          return ok({
            apply: decision.mode,
            applied: false,
            previewHash: decision.previewHash,
            resolvedDefinition,
            businessId: args.businessId ?? null,
            variables: args.variables ?? {},
            notes: ["Nothing was started. To start this instance, call again with apply:\"execute\" and expectedHash:\"" + decision.previewHash + "\"."],
          });
        }

        const result = await engine.startInstance({
          processId: resolved.processId,
          definitionKey: resolved.definitionKey,
          businessId: args.businessId,
          variables: args.variables,
          tenantId: args.tenantId,
        });
        audit({ tool: "camunda_start_instance", outcome: "applied", target: { processId: resolved.processId, instanceKey: result.instanceKey }, previewHash: decision.previewHash, durationMs: Date.now() - started });
        return ok({
          apply: decision.mode,
          applied: true,
          previewHash: decision.previewHash,
          instanceKey: result.instanceKey,
          businessId: result.businessId ?? args.businessId ?? null,
          state: result.state,
          resolvedDefinition,
          notes: result.notes,
        });
      } catch (error) {
        audit({ tool: "camunda_start_instance", outcome: "error", error: { code: (error as ToolError).code ?? "UPSTREAM_ERROR", message: (error as Error).message }, durationMs: Date.now() - started });
        return fail(error);
      }
    },
  );

  server.registerTool(
    "camunda_resolve_incidents",
    {
      title: "Resolve incidents",
      description:
        "Resolve incidents by retrying the failed job or by cancelling the instance. strategy:\"retry\" raises the job's retries and lets the engine continue — use it when the cause is fixed (worker redeployed, external system back). strategy:\"cancel\" cancels the instance and is irreversible. Works on one incident or every open incident of one instance. Always preview first.",
      inputSchema: {
        incidentKey: z.string().optional().describe("Resolve only this incident."),
        instanceKey: z.string().optional().describe("Resolve every open incident of this instance."),
        strategy: z.enum(["retry", "cancel"]).describe("retry is safe-ish and reversible by the engine; cancel is irreversible."),
        retries: z.number().int().min(1).max(100).optional().describe("With retry: how many retries to grant. Camunda 7 default 3, Camunda 8 default 1."),
        apply,
        expectedHash,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const started = Date.now();
      try {
        if (!args.incidentKey && !args.instanceKey) {
          return fail(new ToolError("BAD_INPUT", "Pass incidentKey or instanceKey.", { hint: "Find them with camunda_list_incidents." }));
        }
        assertWritable(config.mode);
        const engine = await adapter();
        const open = await engine.listIncidents({ instanceKey: args.instanceKey, state: "open", limit: 100, offset: 0 });
        const selected = args.incidentKey ? open.items.filter((incident) => incident.incidentKey === args.incidentKey) : open.items;

        // The hash covers which incidents exist right now: an incident that
        // appeared or was resolved between preview and execute changes the set,
        // so the preview no longer describes what would happen.
        const decision = evaluateGuard({ apply: args.apply, expectedHash: args.expectedHash }, {
          incidentKeys: selected.map((incident) => incident.incidentKey).sort(),
          instanceKey: args.instanceKey,
          strategy: args.strategy,
          retries: args.retries,
        });

        if (!decision.shouldApply) {
          audit({ tool: "camunda_resolve_incidents", outcome: "preview", target: { instanceKey: args.instanceKey, incidentKey: args.incidentKey, strategy: args.strategy }, previewHash: decision.previewHash, durationMs: Date.now() - started });
          return ok({
            apply: decision.mode,
            applied: false,
            previewHash: decision.previewHash,
            wouldAffect: selected.map((incident) => ({ incidentKey: incident.incidentKey, instanceKey: incident.instanceKey, activityId: incident.activityId, message: incident.message })),
            notes: selected.length === 0 ? ["No open incident matches, so nothing would change."] : ["Nothing was changed. Call again with apply:\"execute\" and the same expectedHash to apply."],
          });
        }

        const result = await engine.resolveIncidents({ incidentKey: args.incidentKey, instanceKey: args.instanceKey, strategy: args.strategy, retries: args.retries });
        audit({ tool: "camunda_resolve_incidents", outcome: "applied", target: { instanceKey: args.instanceKey, strategy: args.strategy, affected: result.affected.length }, previewHash: decision.previewHash, durationMs: Date.now() - started });
        return ok({ apply: decision.mode, applied: true, previewHash: decision.previewHash, affected: result.affected, batchOperationKey: result.batchOperationKey ?? null, notes: result.notes });
      } catch (error) {
        audit({ tool: "camunda_resolve_incidents", outcome: "error", error: { code: (error as ToolError).code ?? "UPSTREAM_ERROR", message: (error as Error).message }, durationMs: Date.now() - started });
        return fail(error);
      }
    },
  );

  server.registerTool(
    "camunda_cancel_instance",
    {
      title: "Cancel a process instance",
      description:
        "Cancel one running instance with a reason. Irreversible. Requires apply:\"execute\" with the hash from a prior preview. If you are cancelling because of a failed job, camunda_resolve_incidents with strategy:\"cancel\" is the narrower tool.",
      inputSchema: {
        instanceKey: z.string().describe("The instance key/id to cancel."),
        reason: z.string().optional().describe("Stored as the delete reason and visible in history."),
        apply,
        expectedHash,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const started = Date.now();
      try {
        assertWritable(config.mode);
        const engine = await adapter();
        // Read the instance before hashing: cancelling an instance that already
        // finished (or one that is no longer running) is not what the preview
        // showed, so the state belongs in the hash.
        const instance = await engine.getInstance(args.instanceKey);
        const decision = evaluateGuard({ apply: args.apply, expectedHash: args.expectedHash }, {
          instanceKey: args.instanceKey,
          reason: args.reason,
          state: instance?.state ?? null,
          definitionKey: instance?.definitionKey ?? null,
        });
        if (!decision.shouldApply) {
          audit({ tool: "camunda_cancel_instance", outcome: "preview", target: { instanceKey: args.instanceKey }, previewHash: decision.previewHash, durationMs: Date.now() - started });
          return ok({
            apply: decision.mode,
            applied: false,
            previewHash: decision.previewHash,
            instance,
            notes: instance === null ? ["No such running instance."] : ["Nothing was cancelled. Call again with apply:\"execute\" and this expectedHash to cancel."],
          });
        }
        await engine.cancelInstance(args.instanceKey, args.reason);
        audit({ tool: "camunda_cancel_instance", outcome: "applied", target: { instanceKey: args.instanceKey }, previewHash: decision.previewHash, durationMs: Date.now() - started });
        return ok({ apply: decision.mode, applied: true, previewHash: decision.previewHash, instanceKey: args.instanceKey, state: "TERMINATED" });
      } catch (error) {
        audit({ tool: "camunda_cancel_instance", outcome: "error", error: { code: (error as ToolError).code ?? "UPSTREAM_ERROR", message: (error as Error).message }, durationMs: Date.now() - started });
        return fail(error);
      }
    },
  );
}
