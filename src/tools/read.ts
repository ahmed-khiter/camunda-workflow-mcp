/**
 * Read tools. Registered in every mode, because diagnosis is the point of
 * this server and reading cannot break an engine.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CamundaConfig } from "../core/config.js";
import { clampLimit } from "../core/config.js";
import { getAdapter } from "../adapters/index.js";
import { ok, fail, page } from "../core/result.js";
import type { InstanceState, ProcessInstanceSummary } from "../adapters/types.js";

const limit = z.number().int().min(1).max(100).optional().describe("Page size. Defaults to the server's configured page size, hard cap 100.");
const offset = z.number().int().min(0).optional().describe("Number of rows to skip. Use with a truncated response's nextOffset.");

/** One sentence a model can quote, built only from facts that were returned. */
export function summarizeInstance(instance: ProcessInstanceSummary, extras: { incidentCount: number; taskCount: number }): string {
  const business = instance.businessId ? ` (${instance.businessId})` : "";
  const where = instance.currentActivityName ?? instance.currentActivityId;
  const sentences: string[] = [];

  let first = `Instance ${instance.instanceKey}${business} of ${instance.processId} is ${instance.state}`;
  if (where) first += ` at "${where}"`;
  if (instance.startedAt) first += ` since ${instance.startedAt}`;
  sentences.push(`${first}.`);

  if (extras.incidentCount > 0) {
    sentences.push(`${extras.incidentCount} open incident${extras.incidentCount === 1 ? "" : "s"} — see incidents[] for the message and the failing activity.`);
  }
  if (extras.taskCount > 0) {
    sentences.push(`${extras.taskCount} open user task${extras.taskCount === 1 ? "" : "s"} waiting on a human.`);
  }
  if (extras.incidentCount === 0 && extras.taskCount === 0) {
    sentences.push("No open incidents and no open user tasks.");
  }
  return sentences.join(" ");
}

export function registerReadTools(server: McpServer, config: CamundaConfig): void {
  const adapter = () => getAdapter(config);

  server.registerTool(
    "camunda_server_info",
    {
      title: "Which Camunda is this?",
      description:
        "Report which Camunda engine this server is connected to before you use any other tool. Returns the resolved major version (7 or 8), the engine version string, the base URL, the auth mode, and a capabilities object saying which features this engine actually supports (native business id, history, tenants, batch operations, incident retry). Call this first when you do not already know the version, and again if another tool returns VERSION_UNSUPPORTED.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const engine = await adapter();
        const capabilities = await engine.capabilities();
        return ok({
          version: engine.version,
          engineVersion: engine.engineVersion ?? null,
          baseUrl: config.baseUrl,
          authMode: config.auth.mode,
          mode: config.mode,
          businessIdVariable: config.businessIdVariable,
          capabilities,
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "camunda_list_process_definitions",
    {
      title: "List deployed processes",
      description:
        "List deployed process definitions — the catalogue of what can be started. Use this to turn a human process name into a processId or definitionKey; never guess ids. By default only the latest version of each process is returned. This tool never returns instances; to see running work use camunda_list_instances or camunda_diagnose_instance.",
      inputSchema: {
        processId: z.string().optional().describe("Exact BPMN process id, e.g. 'order-approval'."),
        nameContains: z.string().optional().describe("Case-insensitive substring of the definition name, e.g. 'order'."),
        latestOnly: z.boolean().optional().describe("Return only the newest version of each process. Default true."),
        includeSuspended: z.boolean().optional().describe("Include suspended definitions. Default false."),
        limit,
        offset,
        sort: z.enum(["version_desc", "name_asc", "deployed_desc"]).optional().describe("Default version_desc."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const engine = await adapter();
        const result = await engine.listProcessDefinitions({
          processId: args.processId,
          nameContains: args.nameContains,
          latestOnly: args.latestOnly ?? true,
          includeSuspended: args.includeSuspended ?? false,
          limit: clampLimit(config, args.limit),
          offset: args.offset ?? 0,
          sort: args.sort ?? "version_desc",
        });
        const paged = page(result.items, clampLimit(config, args.limit), args.offset ?? 0, result.total);
        return ok({ version: engine.version, definitions: paged.items, ...paged.page, notes: result.notes ?? [] });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "camunda_get_process_definition",
    {
      title: "Read one process definition",
      description:
        "Read one process definition's metadata: name, version, version tag, deployment, resource name, tenant, history TTL, and optionally the BPMN XML or a flat element list. Use includeElements when you need to know which activity ids exist before diagnosing an instance; use includeBpmn when you need the source XML (for example to change and redeploy it). Requires either definitionKey or processId.",
      inputSchema: {
        definitionKey: z.string().optional().describe("The unique handle of one deployed version (v7 processDefinition.id, v8 processDefinitionKey)."),
        processId: z.string().optional().describe("The BPMN process id; combine with version."),
        version: z.union([z.number().int(), z.literal("latest")]).optional().describe("Only with processId. Default latest."),
        includeBpmn: z.boolean().optional().describe("Include the BPMN 2.0 XML. Default false."),
        includeElements: z.boolean().optional().describe("Include a flat list of elements with ids, names and types. Default false."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        if (!args.definitionKey && !args.processId) {
          return fail(new Error("Pass definitionKey or processId."));
        }
        const engine = await adapter();
        const definition = await engine.getProcessDefinition({ definitionKey: args.definitionKey, processId: args.processId, version: args.version });
        if (!definition) {
          return ok({ definition: null, notes: ["No definition matched. List them with camunda_list_process_definitions first."] });
        }
        const payload: Record<string, unknown> = { definition };
        if (args.includeBpmn) payload.bpmnXml = await engine.getBpmnXml(definition.definitionKey);
        if (args.includeElements) {
          const xml = args.includeBpmn ? (payload.bpmnXml as string) : await engine.getBpmnXml(definition.definitionKey);
          payload.elements = extractElements(xml);
        }
        return ok(payload);
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "camunda_list_instances",
    {
      title: "Find process instances",
      description:
        "Find process instances. Use businessId when the user refers to a business reference (an order number, a ticket, a case, a place name — any string the process was started with); it is matched exactly and no format is assumed. Use processId + state to sweep a whole process. Returns one summary row per instance, not the details — to understand why one instance is stuck, follow with camunda_diagnose_instance.",
      inputSchema: {
        businessId: z.string().optional().describe("Exact business reference. Any string; do not reformat or trim it beyond what the user gave."),
        processId: z.string().optional().describe("BPMN process id."),
        definitionKey: z.string().optional().describe("One specific deployed version."),
        state: z.enum(["active", "completed", "terminated", "incident", "any"]).optional().describe("Default active."),
        startedAfter: z.string().optional().describe("ISO-8601 timestamp."),
        startedBefore: z.string().optional().describe("ISO-8601 timestamp."),
        variables: z
          .array(z.object({ name: z.string(), value: z.string() }))
          .optional()
          .describe("Exact variable matches, AND-ed together. Values are compared as strings."),
        limit,
        offset,
        sort: z.enum(["started_desc", "started_asc"]).optional().describe("Default started_desc."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const engine = await adapter();
        const result = await engine.listInstances({
          businessId: args.businessId,
          processId: args.processId,
          definitionKey: args.definitionKey,
          state: (args.state ?? "active") as InstanceState | "any",
          startedAfter: args.startedAfter,
          startedBefore: args.startedBefore,
          variables: args.variables,
          limit: clampLimit(config, args.limit),
          offset: args.offset ?? 0,
          sort: args.sort,
        });
        const paged = page(result.items, clampLimit(config, args.limit), args.offset ?? 0, result.total);
        return ok({ version: engine.version, instances: paged.items, ...paged.page, notes: result.notes ?? [] });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "camunda_diagnose_instance",
    {
      title: "Diagnose one instance",
      description:
        "The main diagnostic tool: explain where one process instance is and why. Accepts a businessId or an instanceKey. Returns the instance state, the activity it is sitting on now (all of them if several tokens are active), its variables, its open incidents with the error message and the failing activity, its open user tasks with assignee and candidate groups, and a one-sentence summary you can quote to a human. If a businessId matches more than one instance, every match is returned with ambiguous: true — pick one and call again with its instanceKey. Makes several upstream calls; call it once per instance rather than in a loop over many instances.",
      inputSchema: {
        businessId: z.string().optional().describe("Exact business reference as stored on the instance. Any string, no assumed format."),
        instanceKey: z.string().optional().describe("The instance key/id."),
        definitionKey: z.string().optional().describe("Narrow a businessId search to one deployed version."),
        includeVariables: z.boolean().optional().describe("Default true."),
        variableNames: z.array(z.string()).optional().describe("Whitelist of variable names. Strongly recommended for wide instances."),
        includeHistory: z.boolean().optional().describe("Include the audit trail. Default false."),
        includeUserTasks: z.boolean().optional().describe("Default true."),
        includeIncidents: z.boolean().optional().describe("Default true."),
        maxIncidents: z.number().int().min(1).max(100).optional().describe("Default 20."),
        maxTasks: z.number().int().min(1).max(100).optional().describe("Default 20."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        if (!args.businessId && !args.instanceKey) {
          return fail(new Error("Pass businessId or instanceKey. To find a business id, use camunda_list_instances first."));
        }
        const engine = await adapter();

        let targets: ProcessInstanceSummary[] = [];
        if (args.instanceKey) {
          const instance = await engine.getInstance(args.instanceKey);
          if (!instance) return ok({ instances: [], total: 0, notes: ["No instance with that key. It may have been deleted, or the id may belong to another engine."] });
          targets = [instance];
        } else {
          const found = await engine.listInstances({
            businessId: args.businessId,
            definitionKey: args.definitionKey,
            state: "any",
            limit: 20,
            offset: 0,
          });
          targets = found.items;
          if (targets.length === 0) {
            return ok({
              instances: [],
              total: 0,
              notes: [
                `No instance carries the business id "${args.businessId}". Check it exactly as the user gave it, or list recent instances with camunda_list_instances.`,
              ],
            });
          }
        }

        const instances = [];
        for (const target of targets) {
          // A finished instance has no runtime state: its variables, activities
          // and incidents live in history, and asking the runtime endpoint
          // answers HTTP 500 ("execution is null"). Read the right side.
          const finished = target.state === "completed" || target.state === "terminated";
          const positions = await engine.getActivityInstances(target.instanceKey, { historic: finished }).catch(() => []);
          const incidents =
            args.includeIncidents === false
              ? []
              : (await engine.listIncidents({ instanceKey: target.instanceKey, state: finished ? "any" : "open", historic: finished, limit: args.maxIncidents ?? 20, offset: 0 })).items;
          const tasks = finished || args.includeUserTasks === false ? [] : (await engine.listUserTasks({ instanceKey: target.instanceKey, limit: args.maxTasks ?? 20, offset: 0 })).items;
          const variables = args.includeVariables === false ? [] : await engine.getVariables(target.instanceKey, { names: args.variableNames, includeLarge: false, historic: finished });
          const history = args.includeHistory ? await engine.getHistory(target.instanceKey, 100) : undefined;

          const current = positions[0];
          const enriched: ProcessInstanceSummary = {
            ...target,
            state: incidents.length > 0 && target.state === "active" ? "incident" : target.state,
            ...(current ? { currentActivityId: current.activityId, currentActivityName: current.activityName } : {}),
          };

          instances.push({
            ...enriched,
            ...(finished ? { finishedAt: target.endedAt, readFromHistory: true } : {}),
            current: current ? { activityId: current.activityId, activityName: current.activityName, activityType: current.activityType, since: current.since } : null,
            ...(positions.length > 1 ? { activeActivities: positions } : {}),
            variables,
            incidents,
            userTasks: tasks,
            ...(history ? { history } : {}),
            summary: summarizeInstance(enriched, { incidentCount: incidents.length, taskCount: tasks.length }),
          });
        }

        return ok({
          version: engine.version,
          total: instances.length,
          ...(instances.length > 1 ? { ambiguous: true } : {}),
          instances,
          notes: [
            ...(instances.length > 1 ? ["More than one instance carries this business id. Choose one by instanceKey for a single answer."] : []),
            ...(instances.some((instance) => instance.readFromHistory)
              ? ["This instance is finished: its state, variables and incidents come from the history tables, and it has no live tasks or tokens."]
              : []),
          ],
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "camunda_list_incidents",
    {
      title: "List incidents",
      description:
        "List open (or resolved) incidents across instances — use this to answer 'what is broken right now', not to explain one instance. Each row names the failing activity, the error message, the job, and the instance it belongs to. For one instance use camunda_diagnose_instance instead.",
      inputSchema: {
        processId: z.string().optional(),
        definitionKey: z.string().optional(),
        instanceKey: z.string().optional(),
        businessId: z.string().optional().describe("Exact business reference; resolved to instances first."),
        errorType: z.string().optional().describe("Engine-specific incident type, e.g. failedJob on Camunda 7 or UNHANDLED_ERROR_EVENT on Camunda 8. Default any."),
        state: z.enum(["open", "resolved", "any"]).optional().describe("Default open."),
        since: z.string().optional().describe("ISO-8601 timestamp."),
        limit,
        offset,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const engine = await adapter();
        let instanceKey = args.instanceKey;
        if (!instanceKey && args.businessId) {
          const found = await engine.listInstances({ businessId: args.businessId, state: "any", limit: 20, offset: 0 });
          if (found.items.length === 0) return ok({ incidents: [], total: 0, notes: [`No instance carries the business id "${args.businessId}".`] });
          if (found.items.length > 1) {
            return ok({
              incidents: [],
              total: 0,
              notes: ["That business id matches several instances. Pass instanceKey instead."],
              candidates: found.items.map((instance) => ({ instanceKey: instance.instanceKey, state: instance.state })),
            });
          }
          instanceKey = found.items[0]!.instanceKey;
        }
        const result = await engine.listIncidents({
          processId: args.processId,
          definitionKey: args.definitionKey,
          instanceKey,
          errorType: args.errorType,
          state: (args.state ?? "open") as "open" | "resolved" | "any",
          since: args.since,
          limit: clampLimit(config, args.limit),
          offset: args.offset ?? 0,
        });
        const paged = page(result.items, clampLimit(config, args.limit), args.offset ?? 0, result.total);
        return ok({ incidents: paged.items, ...paged.page, notes: result.notes ?? [] });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "camunda_list_user_tasks",
    {
      title: "List user tasks",
      description:
        "List human tasks. Filter by instance, process, assignee, or candidate group. Use it for 'what is waiting on people', and use camunda_diagnose_instance when you need one instance's whole picture.",
      inputSchema: {
        instanceKey: z.string().optional(),
        processId: z.string().optional(),
        definitionKey: z.string().optional(),
        assignee: z.string().optional(),
        candidateGroup: z.string().optional(),
        unassigned: z.boolean().optional().describe("Only tasks with no assignee. Default false."),
        nameContains: z.string().optional(),
        dueBefore: z.string().optional().describe("ISO-8601 timestamp."),
        limit,
        offset,
        sort: z.enum(["created_desc", "due_asc"]).optional().describe("Default created_desc."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const engine = await adapter();
        const result = await engine.listUserTasks({
          instanceKey: args.instanceKey,
          processId: args.processId,
          definitionKey: args.definitionKey,
          assignee: args.assignee,
          candidateGroup: args.candidateGroup,
          unassigned: args.unassigned,
          nameContains: args.nameContains,
          dueBefore: args.dueBefore,
          limit: clampLimit(config, args.limit),
          offset: args.offset ?? 0,
          sort: args.sort,
        });
        const paged = page(result.items, clampLimit(config, args.limit), args.offset ?? 0, result.total);
        return ok({ tasks: paged.items, ...paged.page, notes: result.notes ?? [] });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "camunda_get_variables",
    {
      title: "Read instance variables",
      description:
        "Read the variables of one instance (or one scope inside it). Values are returned as stored, with their type. Large values are truncated unless includeLarge is set — check truncated before relying on a value. Read-only and safe to call repeatedly.",
      inputSchema: {
        instanceKey: z.string().describe("The instance key/id."),
        scopeKey: z.string().optional().describe("Read one element's local scope instead of the instance root."),
        names: z.array(z.string()).optional().describe("Whitelist of variable names."),
        nameContains: z.string().optional().describe("Substring filter on the variable name."),
        includeLarge: z.boolean().optional().describe("Return full values instead of truncating at 2000 characters. Default false."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const engine = await adapter();
        const variables = await engine.getVariables(args.instanceKey, {
          names: args.names,
          nameContains: args.nameContains,
          includeLarge: args.includeLarge ?? false,
          ...(args.scopeKey ? { scopeKey: args.scopeKey } : {}),
        });
        return ok({ variables, count: variables.length });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "camunda_list_deployments",
    {
      title: "List deployments",
      description:
        "List recent deployments with the definitions each one created. Use it to confirm what is actually live after a deploy, or to find who deployed a broken version and when. For the catalogue of startable processes use camunda_list_process_definitions. Camunda 8 has no deployment list endpoint in its /v2 API and answers VERSION_UNSUPPORTED — use the process definition list there.",
      inputSchema: {
        processId: z.string().optional().describe("Only deployments that created this process."),
        since: z.string().optional().describe("ISO-8601 timestamp; only deployments at or after it."),
        limit,
        offset,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const engine = await adapter();
        const result = await engine.listDeployments({ processId: args.processId, since: args.since, limit: clampLimit(config, args.limit), offset: args.offset ?? 0 });
        const paged = page(result.items, clampLimit(config, args.limit), args.offset ?? 0, result.total);
        return ok({ deployments: paged.items, ...paged.page, notes: result.notes ?? [] });
      } catch (error) {
        return fail(error);
      }
    },
  );
}

/** Pull element ids/names/types out of BPMN XML without a full parser dependency. */
export function extractElements(bpmnXml: string): Array<{ elementId: string; name?: string; type: string }> {
  const elements: Array<{ elementId: string; name?: string; type: string }> = [];
  // The prefix is not always `bpmn:` (bpmn2:, or a default namespace with no
  // prefix at all are both valid), so match any prefix and keep the local name.
  const pattern = /<([a-zA-Z_][\w.-]*:)?([a-zA-Z]+)\s+([^>]*?)id="([^"]+)"([^>]*)>/g;
  const structural = new Set(["definitions", "process", "sequenceFlow", "incoming", "outgoing", "documentation", "extensionElements", "message", "signal", "error"]);
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(bpmnXml)) !== null) {
    const type = match[2]!;
    if (structural.has(type)) continue;
    const attributes = `${match[3]} ${match[5]}`;
    const nameMatch = /name="([^"]*)"/.exec(attributes);
    elements.push({ elementId: match[4]!, type, ...(nameMatch ? { name: nameMatch[1] } : {}) });
  }
  return elements;
}
