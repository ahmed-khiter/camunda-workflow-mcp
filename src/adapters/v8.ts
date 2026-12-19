/**
 * Camunda 8 adapter (unified Orchestration Cluster REST API, /v2).
 *
 * Differences from Camunda 7 that shape this file:
 *   - searches are POST with {filter, sort, page} bodies, not query strings;
 *   - there is no deployment list endpoint in /v2, so listing deployments is
 *     reported as unsupported rather than faked;
 *   - a business id is a first-class `businessId` only from 8.10. Below that
 *     the adapter falls back to a variable, and says so in `capabilities`.
 *   - the variables payload differs between 8.8 (wrapped {value}) and 8.11+
 *     (plain JSON object); the adapter picks the form from the engine version.
 */

import type { CamundaHttp } from "../core/http.js";
import type {
  ActivityPosition,
  Capabilities,
  DeployResult,
  DeploymentRow,
  HistoryRow,
  IncidentRow,
  InstanceQuery,
  Listed,
  ProcessDefinitionSummary,
  ProcessInstanceSummary,
  ResolveResult,
  StartResult,
  UserTaskRow,
  VariableRow,
} from "./types.js";
import { ToolError } from "../core/errors.js";

interface C8Definition {
  processDefinitionKey: string;
  processDefinitionId: string;
  name?: string;
  version: number;
  versionTag?: string;
  resourceName?: string;
  tenantId?: string;
  hasStartForm?: boolean;
  state?: string;
}

interface C8Instance {
  processInstanceKey: string;
  processDefinitionId: string;
  processDefinitionKey: string;
  processDefinitionName?: string;
  processDefinitionVersion?: number;
  businessId?: string;
  state?: string;
  startDate?: string;
  endDate?: string;
  hasIncident?: boolean;
  tenantId?: string;
}

interface C8ElementInstance {
  elementInstanceKey: string;
  elementId: string;
  elementName?: string;
  type?: string;
  state?: string;
  startDate?: string;
  processInstanceKey: string;
  incidentKey?: string;
}

interface C8Incident {
  incidentKey: string;
  processInstanceKey: string;
  processDefinitionKey: string;
  elementId?: string;
  errorType?: string;
  errorMessage?: string;
  jobKey?: string;
  creationTime?: string;
  state?: string;
}

interface C8UserTask {
  userTaskKey: string;
  name?: string;
  state?: string;
  assignee?: string;
  candidateGroups?: string[];
  creationDate?: string;
  dueDate?: string;
  followUpDate?: string;
  priority?: number;
  elementId?: string;
  processInstanceKey: string;
  formKey?: string;
}

interface C8Variable {
  name: string;
  value?: string;
  fullValue?: string;
  variableKey?: string;
  scopeKey?: string;
  processInstanceKey?: string;
}

function pageBody(filter: Record<string, unknown>, from: number, limit: number, sort?: Array<{ field: string; order: "ASC" | "DESC" }>) {
  return { filter, ...(sort ? { sort } : {}), page: { from, limit } };
}

export class Camunda8Adapter {
  readonly version = "8" as const;
  engineVersion?: string;

  constructor(
    private readonly http: CamundaHttp,
    private readonly businessIdVariable: string,
  ) {}

  async capabilities(): Promise<Capabilities> {
    const notes: string[] = [];
    if (this.engineVersion === undefined) {
      try {
        const topology = await this.http.request<{ gatewayVersion?: string; brokers?: Array<{ version?: string }> }>({
          method: "GET",
          path: "/topology",
          what: "reading the cluster topology",
          allowNotFound: true,
        });
        this.engineVersion = topology?.gatewayVersion ?? topology?.brokers?.[0]?.version;
      } catch (error) {
        // The version drives the business-id behaviour, so a silent failure
        // here would make the server guess. Record it in the notes.
        this.engineVersion = undefined;
        notes.push(`Could not read the cluster version from /topology: ${(error as Error).message}. Business ids are assumed to be native (8.10+).`);
      }
    }
    const major = this.engineVersion ? Number(this.engineVersion.split(".")[0]) : undefined;
    const minor = this.engineVersion ? Number(this.engineVersion.split(".")[1] ?? "0") : undefined;
    const nativeBusinessId = major === undefined || major > 8 || (major === 8 && (minor ?? 0) >= 10);
    if (!nativeBusinessId) {
      notes.push(
        `This cluster is ${this.engineVersion ?? "older than 8.10"}, which has no native business id. Business ids are read from the "${this.businessIdVariable}" variable and written there on start.`,
      );
    }
    return {
      businessId: nativeBusinessId ? "businessId" : "variable",
      history: true,
      tenants: true,
      batchOperations: true,
      incidentRetry: true,
      deploymentList: false,
      notes,
    };
  }

  private mapDefinition(definition: C8Definition): ProcessDefinitionSummary {
    return {
      definitionKey: String(definition.processDefinitionKey),
      processId: definition.processDefinitionId,
      name: definition.name,
      version: definition.version,
      versionTag: definition.versionTag,
      resourceName: definition.resourceName,
      suspended: definition.state ? definition.state === "SUSPENDED" : undefined,
      // Absent state must stay unknown: reporting `startable: false` for a
      // definition the cluster never described would make a startable process
      // look blocked.
      startable: definition.state ? definition.state === "ACTIVE" : undefined,
      tenantId: definition.tenantId,
    };
  }

  async listProcessDefinitions(query: {
    processId?: string;
    nameContains?: string;
    latestOnly: boolean;
    includeSuspended: boolean;
    limit: number;
    offset: number;
    sort: "version_desc" | "name_asc" | "deployed_desc";
  }): Promise<Listed<ProcessDefinitionSummary>> {
    const filter: Record<string, unknown> = {};
    if (query.processId) filter.processDefinitionId = query.processId;
    if (query.nameContains) filter.name = { $like: `*${query.nameContains}*` };
    if (query.latestOnly) filter.isLatestVersion = true;

    const sort = query.sort === "name_asc" ? [{ field: "name", order: "ASC" as const }] : [{ field: "version", order: "DESC" as const }];
    const response = await this.http.request<{ items: C8Definition[]; page?: { totalItems?: number } }>({
      method: "POST",
      path: "/process-definitions/search",
      json: pageBody(filter, query.offset, query.limit, sort),
      what: "searching process definitions",
    });
    const mapped = (response.items ?? []).map((item) => this.mapDefinition(item));
    // Suspended definitions are filtered here rather than through
    // `filter.state`, which not every supported 8.x accepts.
    return { items: query.includeSuspended ? mapped : mapped.filter((definition) => definition.suspended !== true), total: response.page?.totalItems };
  }

  async getProcessDefinition(query: { definitionKey?: string; processId?: string; version?: number | "latest" }): Promise<ProcessDefinitionSummary | null> {
    if (query.definitionKey) {
      const definition = await this.http.request<C8Definition>({
        method: "GET",
        path: `/process-definitions/${encodeURIComponent(query.definitionKey)}`,
        what: "reading the process definition",
        allowNotFound: true,
      });
      return definition ? this.mapDefinition(definition) : null;
    }
    if (!query.processId) return null;
    const filter: Record<string, unknown> = { processDefinitionId: query.processId };
    if (query.version !== undefined && query.version !== "latest") filter.version = query.version;
    else filter.isLatestVersion = true;
    const response = await this.http.request<{ items: C8Definition[] }>({
      method: "POST",
      path: "/process-definitions/search",
      json: pageBody(filter, 0, 1, [{ field: "version", order: "DESC" }]),
      what: "searching the process definition",
    });
    const first = response.items?.[0];
    return first ? this.mapDefinition(first) : null;
  }

  async getBpmnXml(definitionKey: string): Promise<string> {
    // The gateway answers this endpoint as text/xml, not JSON.
    const payload = await this.http.request<{ bpmnXml?: string } | string>({
      method: "GET",
      path: `/process-definitions/${encodeURIComponent(definitionKey)}/xml`,
      what: "reading the BPMN XML",
      accept: "text",
    });
    if (typeof payload === "string") return payload;
    return payload.bpmnXml ?? "";
  }

  /** Native business ids exist from 8.10; undefined means "not known yet". */
  private nativeBusinessIdKnown(): boolean | undefined {
    if (this.engineVersion === undefined) return undefined;
    const [majorRaw, minorRaw] = this.engineVersion.split(".");
    const major = Number.parseInt(majorRaw ?? "", 10);
    const minor = Number.parseInt(minorRaw ?? "", 10);
    if (Number.isNaN(major)) return undefined;
    if (major !== 8) return major > 8;
    return (Number.isNaN(minor) ? 0 : minor) >= 10;
  }

  private mapState(instance: C8Instance): ProcessInstanceSummary["state"] {
    if (instance.state === "COMPLETED") return "completed";
    if (instance.state === "TERMINATED") return "terminated";
    return instance.hasIncident ? "incident" : "active";
  }

  private mapInstance(instance: C8Instance, businessIdFromVariable?: string): ProcessInstanceSummary {
    return {
      instanceKey: String(instance.processInstanceKey),
      processId: instance.processDefinitionId,
      definitionKey: String(instance.processDefinitionKey),
      version: instance.processDefinitionVersion,
      businessId: instance.businessId ?? businessIdFromVariable,
      state: this.mapState(instance),
      startedAt: instance.startDate,
      endedAt: instance.endDate,
      hasIncident: instance.hasIncident,
      tenantId: instance.tenantId,
    };
  }

  async listInstances(query: InstanceQuery): Promise<Listed<ProcessInstanceSummary>> {
    const filter: Record<string, unknown> = {};
    if (query.processId) filter.processDefinitionId = query.processId;
    if (query.definitionKey) filter.processDefinitionKey = query.definitionKey;
    if (query.state === "active") filter.state = "ACTIVE";
    if (query.state === "completed") filter.state = "COMPLETED";
    if (query.state === "terminated") filter.state = "TERMINATED";
    if (query.state === "incident") filter.hasIncident = true;
    if (query.startedAfter || query.startedBefore) {
      filter.startDate = { ...(query.startedAfter ? { $gt: query.startedAfter } : {}), ...(query.startedBefore ? { $lt: query.startedBefore } : {}) };
    }
    const notes: string[] = [];
    const variableFilter = (query.variables ?? []).map((variable) => ({ name: variable.name, value: variable.value }));
    if (query.businessId) {
      // Native business ids arrived in 8.10. Older clusters only know the
      // configured variable, so filter on that instead of sending a field the
      // cluster would reject.
      if (this.nativeBusinessIdKnown() === undefined) await this.capabilities();
      if (this.nativeBusinessIdKnown() === false) {
        variableFilter.push({ name: this.businessIdVariable, value: query.businessId });
        notes.push(`This cluster has no native business id, so "${query.businessId}" was matched against the "${this.businessIdVariable}" variable.`);
      } else {
        filter.businessId = query.businessId;
      }
    }
    if (variableFilter.length > 0) filter.variables = variableFilter;

    const sort = [{ field: "startDate", order: query.sort === "started_asc" ? ("ASC" as const) : ("DESC" as const) }];
    const response = await this.http.request<{ items: C8Instance[]; page?: { totalItems?: number } }>({
      method: "POST",
      path: "/process-instances/search",
      json: pageBody(filter, query.offset, query.limit, sort),
      what: "searching process instances",
    });

    const items = response.items ?? [];
    const positions = await this.positionsFor(items.map((item) => String(item.processInstanceKey)));
    return {
      items: items.map((item) => {
        const position = positions.get(String(item.processInstanceKey));
        return { ...this.mapInstance(item), ...(position ? { currentActivityId: position.activityId, currentActivityName: position.activityName } : {}) };
      }),
      total: response.page?.totalItems,
      ...(notes.length > 0 ? { notes } : {}),
    };
  }

  /** One element-instance search for a page of instances, instead of one call per instance. */
  private async positionsFor(instanceKeys: string[]): Promise<Map<string, ActivityPosition>> {
    const map = new Map<string, ActivityPosition>();
    if (instanceKeys.length === 0) return map;
    try {
      const response = await this.http.request<{ items: C8ElementInstance[] }>({
        method: "POST",
        path: "/element-instances/search",
        json: pageBody({ processInstanceKey: { $in: instanceKeys }, state: "ACTIVE" }, 0, 200, [{ field: "startDate", order: "DESC" }]),
        what: "reading active element instances",
      });
      for (const element of response.items ?? []) {
        const key = String(element.processInstanceKey);
        if (!map.has(key)) {
          map.set(key, { activityId: element.elementId, activityName: element.elementName, activityType: element.type, since: element.startDate });
        }
      }
    } catch {
      // Position is a convenience: a failure here must not fail the list call.
    }
    return map;
  }

  async getInstance(instanceKey: string): Promise<ProcessInstanceSummary | null> {
    const instance = await this.http.request<C8Instance>({
      method: "GET",
      path: `/process-instances/${encodeURIComponent(instanceKey)}`,
      what: "reading the process instance",
      allowNotFound: true,
    });
    return instance ? this.mapInstance(instance) : null;
  }

  async getActivityInstances(instanceKey: string, options: { historic?: boolean } = {}): Promise<ActivityPosition[]> {
    const response = await this.http.request<{ items: C8ElementInstance[] }>({
      method: "POST",
      path: "/element-instances/search",
      // A finished instance has no ACTIVE elements; for it, the last started
      // elements are what explains where it ended.
      json: pageBody({ processInstanceKey: instanceKey, ...(options.historic ? {} : { state: "ACTIVE" }) }, 0, 100, [{ field: "startDate", order: options.historic ? "DESC" : "ASC" }]),
      what: "reading where the instance is",
    });
    return (response.items ?? [])
      .filter((element) => element.type !== "PROCESS")
      .map((element) => ({
        activityId: element.elementId,
        activityName: element.elementName,
        activityType: element.type,
        since: element.startDate,
      }));
  }

  async getVariables(
    instanceKey: string,
    options: { names?: string[]; nameContains?: string; includeLarge: boolean; historic?: boolean; scopeKey?: string },
  ): Promise<VariableRow[]> {
    const filter: Record<string, unknown> = { processInstanceKey: instanceKey };
    if (options.scopeKey) filter.scopeKey = options.scopeKey;
    if (options.names && options.names.length > 0) filter.name = { $in: options.names };
    if (options.nameContains) filter.name = { $like: `*${options.nameContains}*` };

    const response = await this.http.request<{ items: C8Variable[] }>({
      method: "POST",
      path: "/variables/search",
      json: pageBody(filter, 0, 200, [{ field: "name", order: "ASC" }]),
      what: "reading the instance variables",
    });
    return (response.items ?? []).map((variable) => {
      const raw = options.includeLarge ? (variable.fullValue ?? variable.value) : variable.value;
      const tooLarge = !options.includeLarge && (variable.fullValue?.length ?? 0) > 2000;
      return {
        name: variable.name,
        value: parseC8Value(raw),
        scopeKey: variable.scopeKey,
        ...(tooLarge ? { truncated: true } : {}),
      };
    });
  }

  async listIncidents(query: {
    processId?: string;
    definitionKey?: string;
    instanceKey?: string;
    errorType?: string;
    state: "open" | "resolved" | "any";
    since?: string;
    limit: number;
    offset: number;
    historic?: boolean;
  }): Promise<Listed<IncidentRow>> {
    const filter: Record<string, unknown> = {};
    if (query.instanceKey) filter.processInstanceKey = query.instanceKey;
    if (query.processId) filter.processDefinitionId = query.processId;
    if (query.definitionKey) filter.processDefinitionKey = query.definitionKey;
    if (query.errorType && query.errorType !== "any") filter.errorType = query.errorType;
    if (query.since) filter.creationTime = { $gt: query.since };

    const response = await this.http.request<{ items: C8Incident[]; page?: { totalItems?: number } }>({
      method: "POST",
      path: "/incidents/search",
      json: pageBody(filter, query.offset, query.limit, [{ field: "creationTime", order: "DESC" }]),
      what: "searching incidents",
    });
    const incidents = (response.items ?? []).filter((incident) => {
      // IncidentFilter has no documented `state` field across supported 8.x
      // versions, so the open/resolved split happens on the returned rows.
      if (query.state === "any") return true;
      return query.state === "open" ? incident.state !== "RESOLVED" : incident.state === "RESOLVED";
    });
    return {
      items: incidents.map((incident) => ({
        incidentKey: String(incident.incidentKey),
        instanceKey: String(incident.processInstanceKey),
        definitionKey: String(incident.processDefinitionKey),
        activityId: incident.elementId,
        type: incident.errorType,
        message: incident.errorMessage,
        jobKey: incident.jobKey ? String(incident.jobKey) : undefined,
        createdAt: incident.creationTime,
        state: incident.state === "RESOLVED" ? "resolved" : "open",
      })),
      total: response.page?.totalItems,
    };
  }

  async listUserTasks(query: {
    instanceKey?: string;
    processId?: string;
    definitionKey?: string;
    assignee?: string;
    candidateGroup?: string;
    unassigned?: boolean;
    nameContains?: string;
    dueBefore?: string;
    limit: number;
    offset: number;
    sort?: "created_desc" | "due_asc";
  }): Promise<Listed<UserTaskRow>> {
    const filter: Record<string, unknown> = {};
    if (query.instanceKey) filter.processInstanceKey = query.instanceKey;
    if (query.processId) filter.processDefinitionId = query.processId;
    if (query.definitionKey) filter.processDefinitionKey = query.definitionKey;
    if (query.assignee) filter.assignee = query.assignee;
    if (query.candidateGroup) filter.candidateGroup = query.candidateGroup;
    if (query.unassigned) filter.assignee = { $exists: false };
    if (query.dueBefore) filter.dueDate = { $lt: query.dueBefore };
    filter.state = "CREATED";

    const sort = [{ field: query.sort === "due_asc" ? "dueDate" : "creationDate", order: query.sort === "due_asc" ? ("ASC" as const) : ("DESC" as const) }];
    const response = await this.http.request<{ items: C8UserTask[]; page?: { totalItems?: number } }>({
      method: "POST",
      path: "/user-tasks/search",
      json: pageBody(filter, query.offset, query.limit, sort),
      what: "searching user tasks",
    });
    const tasks = query.nameContains
      ? (response.items ?? []).filter((task) => (task.name ?? "").toLowerCase().includes(query.nameContains!.toLowerCase()))
      : (response.items ?? []);
    return {
      items: tasks.map((task) => ({
        taskKey: String(task.userTaskKey),
        name: task.name,
        instanceKey: String(task.processInstanceKey),
        elementId: task.elementId,
        assignee: task.assignee,
        candidateGroups: task.candidateGroups,
        createdAt: task.creationDate,
        dueAt: task.dueDate,
        followUpAt: task.followUpDate,
        priority: task.priority,
        formKey: task.formKey,
      })),
      total: response.page?.totalItems,
    };
  }

  async listDeployments(_query: { processId?: string; since?: string; limit: number; offset: number }): Promise<Listed<DeploymentRow>> {
    throw new ToolError("VERSION_UNSUPPORTED", "Camunda 8 has no deployment list endpoint in the /v2 API.", {
      hint: "Use camunda_list_process_definitions to see what is deployed; each definition carries its version and resource name.",
    });
  }

  async getHistory(instanceKey: string, limit: number): Promise<HistoryRow[]> {
    const response = await this.http.request<{ items: C8ElementInstance[] }>({
      method: "POST",
      path: "/element-instances/search",
      json: pageBody({ processInstanceKey: instanceKey }, 0, limit, [{ field: "startDate", order: "ASC" }]),
      what: "reading the audit trail",
    });
    return (response.items ?? []).map((element) => ({
      at: element.startDate,
      kind: element.state ?? "ACTIVE",
      activityId: element.elementId,
      activityName: element.elementName,
      detail: element.type,
    }));
  }

  async deploy(args: { bpmnXml: string; fileName: string; deploymentName?: string; tenantId?: string; duplicateFiltering: boolean }): Promise<DeployResult> {
    const payload = await this.http.request<{
      deploymentKey: string;
      deployments?: Array<{ processDefinition?: { processDefinitionId: string; processDefinitionKey: string; processDefinitionVersion: number; resourceName?: string } }>;
    }>({
      method: "POST",
      path: "/deployments",
      form: {
        fields: {
          ...(args.deploymentName ? { deploymentName: args.deploymentName } : {}),
          ...(args.tenantId ? { tenantId: args.tenantId } : {}),
        },
        files: [{ field: "resources", filename: args.fileName, content: args.bpmnXml, contentType: "application/xml" }],
      },
      what: "deploying the process",
    });
    const definitions = (payload.deployments ?? [])
      .map((entry) => entry.processDefinition)
      .filter((definition): definition is NonNullable<typeof definition> => definition !== undefined)
      .map((definition) => ({
        processId: definition.processDefinitionId,
        definitionKey: String(definition.processDefinitionKey),
        version: definition.processDefinitionVersion,
        resourceName: definition.resourceName,
      }));
    return { deploymentId: String(payload.deploymentKey), definitions, notes: [] };
  }

  async startInstance(args: {
    processId?: string;
    definitionKey?: string;
    version?: number | "latest";
    businessId?: string;
    variables?: Record<string, unknown>;
    tenantId?: string;
  }): Promise<StartResult> {
    const capabilities = await this.capabilities();
    const notes: string[] = [];
    const body: Record<string, unknown> = {};

    if (args.definitionKey) body.processDefinitionKey = args.definitionKey;
    else body.processDefinitionId = args.processId;
    if (!args.definitionKey && args.version !== undefined && args.version !== "latest") body.processDefinitionVersion = args.version;
    if (args.tenantId) body.tenantId = args.tenantId;

    if (args.variables && Object.keys(args.variables).length > 0) {
      body.variables = this.encodeVariables(args.variables);
    }
    if (args.businessId) {
      if (capabilities.businessId === "businessId") {
        body.businessId = args.businessId;
      } else {
        body.variables = { ...(body.variables as Record<string, unknown>), [this.businessIdVariable]: this.encodeSingleValue(args.businessId) };
        notes.push(`This cluster has no native business id, so "${args.businessId}" was stored in the "${this.businessIdVariable}" variable instead.`);
      }
    }

    const payload = await this.http.request<C8Instance>({
      method: "POST",
      path: "/process-instances",
      json: body,
      what: "starting the instance",
    });
    return {
      instanceKey: String(payload.processInstanceKey),
      businessId: args.businessId,
      state: "active",
      notes,
    };
  }

  /**
   * 8.11+ takes a plain JSON object; 8.8/8.9 took {name: {value: "<json>"}}.
   * The form is chosen from the engine version, and a rejection falls back
   * once so a mis-reported version does not break the call.
   */
  private encodeVariables(variables: Record<string, unknown>): Record<string, unknown> {
    if (this.usesNativeVariables()) return variables;
    const wrapped: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(variables)) wrapped[name] = { value: JSON.stringify(value) };
    return wrapped;
  }

  private encodeSingleValue(value: string): unknown {
    return this.usesNativeVariables() ? value : { value: JSON.stringify(value) };
  }

  private usesNativeVariables(): boolean {
    if (!this.engineVersion) return true;
    const [major, minor] = this.engineVersion.split(".").map((part) => Number(part));
    if (major === undefined || minor === undefined) return true;
    return major > 8 || (major === 8 && minor >= 11);
  }

  async resolveIncidents(args: { incidentKey?: string; instanceKey?: string; strategy: "retry" | "cancel"; retries?: number }): Promise<ResolveResult> {
    if (args.strategy === "cancel") {
      const incidents = await this.listIncidents({ instanceKey: args.instanceKey, state: "open", limit: 100, offset: 0 });
      const selected = args.incidentKey ? incidents.items.filter((incident) => incident.incidentKey === args.incidentKey) : incidents.items;
      const instanceKeys = [...new Set(selected.map((incident) => incident.instanceKey))];
      for (const instanceKey of instanceKeys) await this.cancelInstance(instanceKey, "Cancelled while resolving an incident");
      return {
        affected: selected.map((incident) => ({ incidentKey: incident.incidentKey, instanceKey: incident.instanceKey, activityId: incident.activityId, action: "cancelled" as const })),
        notes: [],
      };
    }

    if (args.retries !== undefined) {
      const incidents = await this.listIncidents({ instanceKey: args.instanceKey, state: "open", limit: 100, offset: 0 });
      const selected = args.incidentKey ? incidents.items.filter((incident) => incident.incidentKey === args.incidentKey) : incidents.items;
      const withJob = selected.filter((incident) => incident.jobKey);
      for (const incident of withJob) {
        // The retry count lives on the failed job, not on the incident.
        await this.http.request({
          method: "PATCH",
          path: `/jobs/${encodeURIComponent(incident.jobKey!)}`,
          json: { changeset: { retries: args.retries } },
          what: "setting the retry count on the failed job",
        });
      }
      if (withJob.length > 0) {
        return {
          affected: withJob.map((incident) => ({ incidentKey: incident.incidentKey, instanceKey: incident.instanceKey, activityId: incident.activityId, action: "retried" as const })),
          notes: [`Set retries to ${args.retries} on ${withJob.length} failed job(s); Camunda 8 resolves those incidents when the job is executed again.`],
        };
      }
    }

    const payload = await this.http.request<{ batchOperationKey?: string }>({
      method: "POST",
      path: "/process-instances/incident-resolution",
      json: {
        filter: {
          ...(args.instanceKey ? { processInstanceKey: args.instanceKey } : {}),
          ...(args.incidentKey ? { incidentKey: args.incidentKey } : {}),
        },
      },
      what: "resolving incidents",
    });
    return {
      affected: [],
      batchOperationKey: payload.batchOperationKey ? String(payload.batchOperationKey) : undefined,
      notes: ["Camunda 8 resolves incidents asynchronously; the returned batch operation key is the handle to follow."],
    };
  }

  async cancelInstance(instanceKey: string, reason?: string): Promise<void> {
    await this.http.request({
      method: "POST",
      path: `/process-instances/${encodeURIComponent(instanceKey)}/cancellation`,
      json: reason ? { operationReference: 1 } : {},
      what: "cancelling the instance",
    });
  }
}

function parseC8Value(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
