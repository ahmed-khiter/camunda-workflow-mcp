/**
 * Camunda 7 adapter (engine-rest).
 *
 * Every endpoint here was exercised against a real Camunda 7.22 engine. Two
 * things that reading the docs would have got wrong are encoded below:
 *   - starting an instance is POST /process-definition/key/{key}/start;
 *     POST /process-instance is the *query* endpoint and rejects a start body.
 *   - a process without camunda:historyTimeToLive is refused at deploy time,
 *     so the BPMN builder emits it (see bpmn/build.ts).
 */

import type { CamundaHttp } from "../core/http.js";
import { ToolError } from "../core/errors.js";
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

interface C7Definition {
  id: string;
  key: string;
  name?: string;
  version: number;
  versionTag?: string;
  resource?: string;
  deploymentId?: string;
  suspended?: boolean;
  startableInTasklist?: boolean;
  tenantId?: string;
  historyTimeToLive?: number | string;
}

interface C7Instance {
  id: string;
  definitionId: string;
  definitionKey?: string;
  businessKey?: string;
  ended?: boolean;
  suspended?: boolean;
  tenantId?: string;
}

interface C7HistoryInstance {
  id: string;
  processDefinitionId: string;
  processDefinitionKey: string;
  processDefinitionName?: string;
  businessKey?: string;
  startTime?: string;
  endTime?: string;
  deleteReason?: string | null;
  state?: string;
  tenantId?: string;
}

interface C7Incident {
  id: string;
  processInstanceId: string;
  processDefinitionId: string;
  activityId?: string;
  incidentType?: string;
  incidentMessage?: string;
  incidentTimestamp?: string;
  incidentState?: string;
  jobId?: string;
  configuration?: string;
}

interface C7Task {
  id: string;
  name?: string;
  assignee?: string;
  created?: string;
  due?: string;
  followUp?: string;
  priority?: number;
  taskDefinitionKey?: string;
  processInstanceId: string;
  formKey?: string;
}

interface C7Deployment {
  id: string;
  name?: string;
  deploymentTime?: string;
  source?: string;
  tenantId?: string;
  deployedProcessDefinitions?: Record<string, C7Definition>;
}

export function toC7Variables(variables: Record<string, unknown>): Record<string, { value: unknown; type: string }> {
  const out: Record<string, { value: unknown; type: string }> = {};
  for (const [name, value] of Object.entries(variables)) {
    if (value === null || value === undefined) {
      out[name] = { value: null, type: "Null" };
    } else if (typeof value === "string") {
      out[name] = { value, type: "String" };
    } else if (typeof value === "boolean") {
      out[name] = { value, type: "Boolean" };
    } else if (typeof value === "number") {
      out[name] = Number.isInteger(value) ? { value, type: "Integer" } : { value, type: "Double" };
    } else {
      // Camunda 7 has no native map type on the REST surface: JSON is a string there.
      out[name] = { value: JSON.stringify(value), type: "Json" };
    }
  }
  return out;
}

export class Camunda7Adapter {
  readonly version = "7" as const;
  engineVersion?: string;

  constructor(private readonly http: CamundaHttp) {}

  async capabilities(): Promise<Capabilities> {
    const notes: string[] = [];
    if (this.engineVersion === undefined) {
      const version = await this.http.request<{ version?: string }>({
        method: "GET",
        path: "/version",
        what: "reading the engine version",
        allowNotFound: true,
      });
      this.engineVersion = version?.version;
      if (!this.engineVersion) notes.push("The engine did not report a version string; version-specific notes may be imprecise.");
    }
    return {
      businessId: "businessKey",
      history: true,
      tenants: true,
      batchOperations: false,
      incidentRetry: true,
      deploymentList: true,
      notes,
    };
  }

  private mapDefinition(definition: C7Definition): ProcessDefinitionSummary {
    return {
      definitionKey: definition.id,
      processId: definition.key,
      name: definition.name,
      version: definition.version,
      versionTag: definition.versionTag,
      resourceName: definition.resource,
      deploymentId: definition.deploymentId,
      suspended: definition.suspended,
      startable: definition.suspended === true || definition.startableInTasklist === false ? false : true,
      tenantId: definition.tenantId,
      historyTimeToLive: definition.historyTimeToLive === undefined ? undefined : String(definition.historyTimeToLive),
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
    const sortBy = query.sort === "name_asc" ? "name" : "version";
    const sortOrder = query.sort === "name_asc" ? "asc" : "desc";
    const items = await this.http.request<C7Definition[]>({
      method: "GET",
      path: "/process-definition",
      query: {
        key: query.processId,
        nameLike: query.nameContains ? `%${query.nameContains}%` : undefined,
        latestVersion: query.latestOnly ? true : undefined,
        suspended: query.includeSuspended ? undefined : false,
        sortBy,
        sortOrder,
        maxResults: query.limit,
        firstResult: query.offset,
      },
      what: "listing process definitions",
    });
    return { items: items.map((item) => this.mapDefinition(item)) };
  }

  async getProcessDefinition(query: { definitionKey?: string; processId?: string; version?: number | "latest" }): Promise<ProcessDefinitionSummary | null> {
    let path: string;
    if (query.definitionKey) {
      path = `/process-definition/${encodeURIComponent(query.definitionKey)}`;
    } else if (query.processId) {
      path =
        query.version === undefined || query.version === "latest"
          ? `/process-definition/key/${encodeURIComponent(query.processId)}`
          : `/process-definition/key/${encodeURIComponent(query.processId)}/version/${query.version}`;
    } else {
      return null;
    }
    const definition = await this.http.request<C7Definition>({
      method: "GET",
      path,
      what: "reading the process definition",
      allowNotFound: true,
    });
    return definition ? this.mapDefinition(definition) : null;
  }

  async getBpmnXml(definitionKey: string): Promise<string> {
    const payload = await this.http.request<{ bpmn20Xml?: string; id?: string }>({
      method: "GET",
      path: `/process-definition/${encodeURIComponent(definitionKey)}/xml`,
      what: "reading the BPMN XML",
    });
    return payload.bpmn20Xml ?? "";
  }

  private mapInstance(instance: C7Instance, history?: C7HistoryInstance): ProcessInstanceSummary {
    const state = history ? this.stateFromHistory(history) : instance.suspended ? "active" : instance.ended ? "completed" : "active";
    return {
      instanceKey: instance.id,
      processId: history?.processDefinitionKey ?? instance.definitionKey ?? this.processIdFromDefinitionId(instance.definitionId),
      definitionKey: history?.processDefinitionId ?? instance.definitionId,
      businessId: history?.businessKey ?? instance.businessKey,
      state,
      startedAt: history?.startTime,
      endedAt: history?.endTime,
      tenantId: history?.tenantId ?? instance.tenantId,
    };
  }

  private processIdFromDefinitionId(definitionId: string): string {
    // "order-approval:3:9c1b..." -> "order-approval"
    const parts = definitionId.split(":");
    return parts.length > 1 ? parts[0]! : definitionId;
  }

  private stateFromHistory(history: C7HistoryInstance): ProcessInstanceSummary["state"] {
    const state = history.state?.toUpperCase();
    if (state === "EXTERNALLY_TERMINATED" || state === "INTERNALLY_TERMINATED") return "terminated";
    if (state === "COMPLETED") return "completed";
    if (history.deleteReason) return "terminated";
    if (history.endTime) return "completed";
    return "active";
  }

  async listInstances(query: InstanceQuery): Promise<Listed<ProcessInstanceSummary>> {
    if (query.state === "completed" || query.state === "terminated") {
      return this.listFinishedInstances(query);
    }
    if (query.state === "any") {
      // Camunda 7's runtime API only knows running instances. Answering "any"
      // from it alone reports a finished instance as nonexistent, which is a
      // confident wrong answer — so merge runtime and history.
      const [running, completed, terminated] = await Promise.all([
        this.listInstances({ ...query, state: "active" }),
        this.listFinishedInstances({ ...query, state: "completed" }),
        this.listFinishedInstances({ ...query, state: "terminated" }),
      ]);
      const seen = new Set<string>();
      const items = [...running.items, ...completed.items, ...terminated.items].filter((instance) => {
        if (seen.has(instance.instanceKey)) return false;
        seen.add(instance.instanceKey);
        return true;
      });
      this.assertBusinessFilterApplied(query.businessId, items);
      return { items, total: items.length, notes: ['state:"any" merges the runtime API with the history API.'] };
    }
    if (query.state === "incident") {
      const incidents = await this.listIncidents({ processId: query.processId, definitionKey: query.definitionKey, state: "open", limit: query.limit, offset: 0 });
      const keys = [...new Set(incidents.items.map((incident) => incident.instanceKey))];
      const items: ProcessInstanceSummary[] = [];
      for (const key of keys.slice(query.offset, query.offset + query.limit)) {
        const instance = await this.getInstance(key);
        if (instance) items.push({ ...instance, state: "incident", hasIncident: true });
      }
      return { items, total: keys.length };
    }

    // Camunda 7 takes sortBy/sortOrder at the top level of the DTO and has no
    // startTime ordering on the runtime query; instanceId follows creation order.
    const body: Record<string, unknown> = {
      sortBy: "instanceId",
      sortOrder: query.sort === "started_asc" ? "asc" : "desc",
    };
    if (query.businessId) body.businessKey = query.businessId;
    if (query.processId) body.processDefinitionKey = query.processId;
    if (query.definitionKey) body.processDefinitionId = query.definitionKey;
    if (query.startedAfter) body.startedAfter = query.startedAfter;
    if (query.startedBefore) body.startedBefore = query.startedBefore;
    if (query.variables && query.variables.length > 0) {
      body.variables = query.variables.map((variable) => ({ name: variable.name, operator: "eq", value: variable.value }));
    }
    if (query.state === undefined || query.state === "active") body.unfinished = true;

    const items = await this.http.request<C7Instance[]>({
      method: "POST",
      path: "/process-instance",
      query: { maxResults: query.limit, firstResult: query.offset },
      json: body,
      what: "listing process instances",
    });

    this.assertBusinessFilterApplied(query.businessId, items.map((instance) => this.mapInstance(instance)));

    const mapped = await Promise.all(
      items.map(async (instance) => {
        const current = await this.firstActiveActivity(instance.id);
        return { ...this.mapInstance(instance), ...(current ? { currentActivityId: current.activityId, currentActivityName: current.activityName } : {}) };
      }),
    );
    return { items: mapped };
  }

  /**
   * Camunda 7 ignores unknown query parameters, so a filter that is not
   * supported (or misspelled) returns everything. Verify instead of trusting.
   */
  private assertBusinessFilterApplied(businessId: string | undefined, items: ProcessInstanceSummary[]): void {
    if (!businessId) return;
    const mismatched = items.filter((instance) => instance.businessId !== businessId);
    if (mismatched.length > 0) {
      throw new ToolError("UPSTREAM_ERROR", `The engine ignored the business id filter: ${mismatched.length} of ${items.length} returned instances do not carry "${businessId}".`, {
        hint: "This is a server bug, not your input. Do not trust these rows; report it rather than working around it.",
        details: { requested: businessId, returned: mismatched.slice(0, 5).map((instance) => instance.businessId ?? null) },
      });
    }
  }

  private async listFinishedInstances(query: InstanceQuery): Promise<Listed<ProcessInstanceSummary>> {
    const filters = {
      processDefinitionKey: query.processId,
      processDefinitionId: query.definitionKey,
      // Camunda 7's history query uses processInstanceBusinessKey. `businessKey`
      // is not a parameter there and is silently ignored, which would return
      // every finished instance as if they matched.
      processInstanceBusinessKey: query.businessId,
      finished: true,
      startedAfter: query.startedAfter,
      startedBefore: query.startedBefore,
    };
    const history = await this.http.request<C7HistoryInstance[]>({
      method: "GET",
      path: "/history/process-instance",
      query: {
        ...filters,
        sortBy: "endTime",
        sortOrder: query.sort === "started_asc" ? "asc" : "desc",
        maxResults: query.limit,
        firstResult: query.offset,
      },
      what: "listing finished process instances",
    });
    // The page size is not the answer to "how many matched"; count with the same
    // filters so a caller can tell a full page from a complete result.
    const counted = await this.http
      .request<{ count: number }>({ method: "GET", path: "/history/process-instance/count", query: filters, what: "counting finished process instances" })
      .catch(() => undefined);
    const wanted = query.state === "terminated" ? "terminated" : "completed";
    const items = history
      .map((entry) => this.mapInstance({ id: entry.id, definitionId: entry.processDefinitionId, businessKey: entry.businessKey }, entry))
      .filter((entry) => entry.state === wanted);
    this.assertBusinessFilterApplied(query.businessId, items);
    return { items, total: counted?.count ?? items.length, notes: ["Finished instances come from the history API; the runtime API only knows running ones."] };
  }

  async getInstance(instanceKey: string): Promise<ProcessInstanceSummary | null> {
    const instance = await this.http.request<C7Instance>({
      method: "GET",
      path: `/process-instance/${encodeURIComponent(instanceKey)}`,
      what: "reading the process instance",
      allowNotFound: true,
    });
    if (instance) return this.mapInstance(instance);

    const history = await this.http.request<C7HistoryInstance>({
      method: "GET",
      path: `/history/process-instance/${encodeURIComponent(instanceKey)}`,
      what: "reading the finished instance from history",
      allowNotFound: true,
    });
    if (!history) return null;
    return this.mapInstance({ id: history.id, definitionId: history.processDefinitionId, businessKey: history.businessKey }, history);
  }

  async getActivityInstances(instanceKey: string, options: { historic?: boolean } = {}): Promise<ActivityPosition[]> {
    if (options.historic) {
      // The runtime activity tree does not exist for a finished instance.
      const rows = await this.http.request<Array<{ activityId: string; activityType?: string; activityName?: string; startTime?: string; endTime?: string; canceled?: boolean }>>({
        method: "GET",
        path: "/history/activity-instance",
        query: { processInstanceId: instanceKey, sortBy: "startTime", sortOrder: "desc", maxResults: 50 },
        what: "reading where the finished instance went",
      });
      return rows
        .filter((row) => row.activityType !== "processDefinition")
        .map((row) => ({ activityId: row.activityId, activityName: row.activityName, activityType: row.activityType, since: row.startTime }));
    }
    interface Node {
      activityId: string;
      activityType: string;
      activityName?: string;
      childActivityInstances?: Node[];
    }
    const tree = await this.http.request<Node>({
      method: "GET",
      path: `/process-instance/${encodeURIComponent(instanceKey)}/activity-instances`,
      what: "reading where the instance is",
      allowNotFound: true,
    });
    if (!tree) return [];
    const positions: ActivityPosition[] = [];
    const walk = (node: Node, depth: number): void => {
      if (node.activityType !== "processDefinition") {
        positions.push({ activityId: node.activityId, activityName: node.activityName, activityType: node.activityType });
      }
      for (const child of node.childActivityInstances ?? []) walk(child, depth + 1);
    };
    for (const child of tree.childActivityInstances ?? []) walk(child, 1);
    return positions;
  }

  private async firstActiveActivity(instanceKey: string): Promise<ActivityPosition | undefined> {
    try {
      const positions = await this.getActivityInstances(instanceKey);
      return positions[0];
    } catch {
      // A missing position must not fail a list call; the field is simply omitted.
      return undefined;
    }
  }

  async getVariables(
    instanceKey: string,
    options: { names?: string[]; nameContains?: string; includeLarge: boolean; historic?: boolean; scopeKey?: string },
  ): Promise<VariableRow[]> {
    if (options.historic) {
      // A finished instance has no runtime variables: the runtime endpoint
      // answers HTTP 500 "execution is null". Read the history table instead.
      const rows = await this.http.request<Array<{ name: string; value?: string; type?: string }>>({
        method: "GET",
        path: "/history/variable-instance",
        query: { processInstanceId: instanceKey, maxResults: 500 },
        what: "reading the finished instance's variables from history",
      });
      return rows
        .filter((row) => (options.names && options.names.length > 0 ? options.names.includes(row.name) : true))
        .filter((row) => (options.nameContains ? row.name.toLowerCase().includes(options.nameContains.toLowerCase()) : true))
        .map((row) => {
          let value: unknown = row.value;
          if (typeof row.value === "string") {
            try {
              value = JSON.parse(row.value);
            } catch {
              value = row.value;
            }
          }
          const asText = typeof value === "string" ? value : JSON.stringify(value);
          const tooLarge = !options.includeLarge && asText !== undefined && asText.length > 2000;
          return { name: row.name, value: tooLarge ? `${asText.slice(0, 2000)}…` : value, type: row.type, ...(tooLarge ? { truncated: true } : {}) };
        });
    }
    // scopeKey asks for one element's local variables; the instance endpoint
    // only ever answers for the instance root.
    const payload = await this.http.request<Record<string, { value: unknown; type?: string }>>({
      method: "GET",
      path: options.scopeKey
        ? `/execution/${encodeURIComponent(options.scopeKey)}/localVariables`
        : `/process-instance/${encodeURIComponent(instanceKey)}/variables`,
      what: options.scopeKey ? "reading one scope's variables" : "reading the instance variables",
    });
    return Object.entries(payload)
      .filter(([name]) => (options.names && options.names.length > 0 ? options.names.includes(name) : true))
      .filter(([name]) => (options.nameContains ? name.toLowerCase().includes(options.nameContains.toLowerCase()) : true))
      .map(([name, variable]) => {
        const value = variable.value;
        const asText = typeof value === "string" ? value : JSON.stringify(value);
        const tooLarge = !options.includeLarge && asText !== undefined && asText.length > 2000;
        return {
          name,
          value: tooLarge ? `${asText.slice(0, 2000)}…` : value,
          type: variable.type,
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
    if (query.historic) {
      // Open incidents are deleted with the instance; the history table keeps
      // what failed and why.
      const rows = await this.http.request<
        Array<{ id: string; processInstanceId: string; processDefinitionId: string; activityId?: string; incidentMessage?: string; createTime?: string; endTime?: string; jobDefinitionId?: string; incidentType?: string }>
      >({
        method: "GET",
        path: "/history/incident",
        query: { processInstanceId: query.instanceKey, processDefinitionKeyIn: query.processId, incidentType: query.errorType && query.errorType !== "any" ? query.errorType : undefined, maxResults: query.limit, firstResult: query.offset },
        what: "reading the finished instance's incidents from history",
      });
      return {
        items: rows.map((row) => ({
          incidentKey: row.id,
          instanceKey: row.processInstanceId,
          definitionKey: row.processDefinitionId,
          activityId: row.activityId,
          type: row.incidentType ?? "unknown",
          message: row.incidentMessage,
          createdAt: row.createTime,
          state: row.endTime ? "resolved" : "open",
        })),
        total: rows.length,
        notes: ["These incidents come from the history table; an incident that ended with the instance is listed with its end time."],
      };
    }
    if (query.state === "resolved") {
      const history = await this.http.request<
        Array<{ id: string; processInstanceId: string; processDefinitionId: string; activityId?: string; incidentMessage?: string; createTime?: string; jobDefinitionId?: string }>
      >({
        method: "GET",
        path: "/history/incident",
        query: { processInstanceId: query.instanceKey, processDefinitionId: query.definitionKey, resolved: true, maxResults: query.limit, firstResult: query.offset },
        what: "listing resolved incidents",
      });
      return {
        items: history.map((entry) => ({
          incidentKey: entry.id,
          instanceKey: entry.processInstanceId,
          definitionKey: entry.processDefinitionId,
          processId: this.processIdFromDefinitionId(entry.processDefinitionId),
          activityId: entry.activityId,
          message: entry.incidentMessage,
          createdAt: entry.createTime,
          state: "resolved" as const,
        })),
        notes: ["Resolved incidents come from the history API."],
      };
    }

    const incidents = await this.http.request<C7Incident[]>({
      method: "GET",
      path: "/incident",
      query: {
        processInstanceId: query.instanceKey,
        processDefinitionId: query.definitionKey,
        // GET /incident has no processDefinitionKey; only processDefinitionKeyIn.
        processDefinitionKeyIn: query.processId,
        incidentTimestampAfter: query.since,
        incidentType: query.errorType && query.errorType !== "any" ? query.errorType : undefined,
        sortBy: "incidentTimestamp",
        sortOrder: "desc",
        maxResults: query.limit,
        firstResult: query.offset,
      },
      what: "listing incidents",
    });
    return {
      items: incidents.map((incident) => ({
        incidentKey: incident.id,
        instanceKey: incident.processInstanceId,
        definitionKey: incident.processDefinitionId,
        processId: this.processIdFromDefinitionId(incident.processDefinitionId),
        activityId: incident.activityId,
        type: incident.incidentType,
        message: incident.incidentMessage,
        jobKey: incident.jobId,
        createdAt: incident.incidentTimestamp,
        state: "open" as const,
      })),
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
    const tasks = await this.http.request<C7Task[]>({
      method: "GET",
      path: "/task",
      query: {
        processInstanceId: query.instanceKey,
        processDefinitionKey: query.processId,
        processDefinitionId: query.definitionKey,
        assignee: query.assignee,
        candidateGroup: query.candidateGroup,
        nameLike: query.nameContains ? `%${query.nameContains}%` : undefined,
        unassigned: query.unassigned ? true : undefined,
        dueBefore: query.dueBefore,
        sortBy: query.sort === "due_asc" ? "dueDate" : "created",
        sortOrder: query.sort === "due_asc" ? "asc" : "desc",
        maxResults: query.limit,
        firstResult: query.offset,
      },
      what: "listing user tasks",
    });
    return {
      items: tasks.map((task) => ({
        taskKey: task.id,
        name: task.name,
        instanceKey: task.processInstanceId,
        elementId: task.taskDefinitionKey,
        assignee: task.assignee,
        createdAt: task.created,
        dueAt: task.due,
        followUpAt: task.followUp,
        priority: task.priority,
        formKey: task.formKey,
      })),
    };
  }

  async listDeployments(query: { processId?: string; since?: string; limit: number; offset: number }): Promise<Listed<DeploymentRow>> {
    const deployments = await this.http.request<C7Deployment[]>({
      method: "GET",
      path: "/deployment",
      query: { sortBy: "deploymentTime", sortOrder: "desc", maxResults: query.limit, firstResult: query.offset },
      what: "listing deployments",
    });
    const rows = deployments.map((deployment) => ({
      deploymentId: deployment.id,
      name: deployment.name,
      deployedAt: deployment.deploymentTime,
      source: deployment.source,
      tenantId: deployment.tenantId,
      resources: Object.values(deployment.deployedProcessDefinitions ?? {}).map((definition) => ({ name: definition.resource ?? definition.key })),
      // The map is keyed by the definition id ("order-approval:3:uuid"), not by
      // the process key; the model needs the key to call start_instance.
      definitions: Object.values(deployment.deployedProcessDefinitions ?? {}).map((definition) => ({
        processId: definition.key,
        definitionKey: definition.id,
        version: definition.version,
      })),
    }));
    const filtered = query.processId ? rows.filter((row) => row.definitions.some((definition) => definition.processId === query.processId)) : rows;
    const since = query.since ? new Date(query.since).getTime() : undefined;
    const inWindow = since === undefined ? filtered : filtered.filter((row) => (row.deployedAt ? new Date(row.deployedAt).getTime() >= since : true));
    return { items: inWindow, notes: query.processId ? ["Camunda 7 has no server-side filter by process id; filtering happens after the page is fetched."] : [] };
  }

  async getHistory(instanceKey: string, limit: number): Promise<HistoryRow[]> {
    const details = await this.http.request<
      Array<{ type?: string; activityInstanceId?: string; activityName?: string; activityId?: string; time?: string; variableName?: string; value?: unknown }>
    >({
      method: "GET",
      path: "/history/detail",
      query: { processInstanceId: instanceKey, sortBy: "occurrence", sortOrder: "asc", maxResults: limit },
      what: "reading the audit trail",
    });
    return details
      .filter((detail) => detail.type !== "variableUpdate")
      .map((detail) => ({
        at: detail.time,
        kind: detail.type ?? "unknown",
        activityId: detail.activityId ?? detail.activityInstanceId,
        activityName: detail.activityName,
      }));
  }

  async deploy(args: { bpmnXml: string; fileName: string; deploymentName?: string; tenantId?: string; duplicateFiltering: boolean }): Promise<DeployResult> {
    const payload = await this.http.request<{ id: string; deployedProcessDefinitions?: Record<string, C7Definition> }>({
      method: "POST",
      path: "/deployment/create",
      form: {
        fields: {
          "deployment-name": args.deploymentName ?? args.fileName.replace(/\.bpmn$/, ""),
          "deployment-source": "camunda-workflow-mcp",
          "enable-duplicate-filtering": String(args.duplicateFiltering),
          "deploy-changed-only": String(args.duplicateFiltering),
          ...(args.tenantId ? { "tenant-id": args.tenantId } : {}),
        },
        files: [{ field: args.fileName, filename: args.fileName, content: args.bpmnXml, contentType: "text/xml" }],
      },
      what: "deploying the process",
    });
    return {
      deploymentId: payload.id,
      // The map is keyed by the definition id ("order-approval:3:uuid"), not by
      // the process key; the model needs the key to call start_instance.
      definitions: Object.values(payload.deployedProcessDefinitions ?? {}).map((definition) => ({
        processId: definition.key,
        definitionKey: definition.id,
        version: definition.version,
        resourceName: definition.resource,
      })),
      notes: [],
    };
  }

  async startInstance(args: {
    processId?: string;
    definitionKey?: string;
    version?: number | "latest";
    businessId?: string;
    variables?: Record<string, unknown>;
    tenantId?: string;
  }): Promise<StartResult> {
    const path = args.definitionKey
      ? `/process-definition/${encodeURIComponent(args.definitionKey)}/start`
      : args.version === undefined || args.version === "latest"
        ? `/process-definition/key/${encodeURIComponent(args.processId ?? "")}/start`
        : `/process-definition/key/${encodeURIComponent(args.processId ?? "")}/version/${args.version}/start`;

    const payload = await this.http.request<C7Instance>({
      method: "POST",
      path,
      json: {
        ...(args.businessId ? { businessKey: args.businessId } : {}),
        ...(args.variables ? { variables: toC7Variables(args.variables) } : {}),
        ...(args.tenantId ? { tenantId: args.tenantId } : {}),
      },
      what: "starting the instance",
    });
    return {
      instanceKey: payload.id,
      businessId: payload.businessKey,
      state: "active",
      notes: [],
    };
  }

  async resolveIncidents(args: { incidentKey?: string; instanceKey?: string; strategy: "retry" | "cancel"; retries?: number }): Promise<ResolveResult> {
    const incidents = await this.listIncidents({ instanceKey: args.instanceKey, state: "open", limit: 100, offset: 0 });
    const selected = args.incidentKey ? incidents.items.filter((incident) => incident.incidentKey === args.incidentKey) : incidents.items;
    if (selected.length === 0) return { affected: [], notes: ["No open incident matched."] };

    if (args.strategy === "cancel") {
      const instanceKeys = [...new Set(selected.map((incident) => incident.instanceKey))];
      for (const instanceKey of instanceKeys) {
        await this.cancelInstance(instanceKey, "Cancelled while resolving an incident");
      }
      return {
        affected: selected.map((incident) => ({ incidentKey: incident.incidentKey, instanceKey: incident.instanceKey, activityId: incident.activityId, action: "cancelled" as const })),
        notes: [],
      };
    }

    const retries = args.retries ?? 3;
    const affected: ResolveResult["affected"] = [];
    for (const incident of selected) {
      let jobKey = incident.jobKey;
      if (!jobKey) {
        const jobs = await this.http.request<Array<{ id: string }>>({
          method: "GET",
          path: "/job",
          query: { processInstanceId: incident.instanceKey, activityId: incident.activityId },
          what: "finding the failed job behind the incident",
        });
        jobKey = jobs[0]?.id;
      }
      if (!jobKey) continue;
      await this.http.request({
        method: "PUT",
        path: `/job/${encodeURIComponent(jobKey)}/retries`,
        json: { retries },
        what: "retrying the failed job",
      });
      affected.push({ incidentKey: incident.incidentKey, instanceKey: incident.instanceKey, activityId: incident.activityId, jobKey, action: "retried" });
    }
    return { affected, notes: affected.length === 0 ? ["No job was attached to the selected incidents, so nothing was retried."] : [] };
  }

  async cancelInstance(instanceKey: string, reason?: string): Promise<void> {
    await this.http.request({
      method: "DELETE",
      path: `/process-instance/${encodeURIComponent(instanceKey)}`,
      query: { deleteReason: reason },
      what: "cancelling the instance",
    });
  }
}
