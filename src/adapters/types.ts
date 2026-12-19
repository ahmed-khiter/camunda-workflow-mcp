/**
 * The shapes every tool works with, independent of the Camunda version.
 *
 * The two adapters map engine-specific payloads onto these, so a tool never
 * branches on version. Where a version genuinely cannot provide a field, the
 * field is absent (not empty, not invented) and the adapter records why in
 * `notes`.
 */

export type InstanceState = "active" | "completed" | "terminated" | "incident";

export interface ProcessDefinitionSummary {
  /** Unique handle of one deployed version (v7: processDefinition.id, v8: processDefinitionKey). */
  definitionKey: string;
  /** The BPMN process id, stable across versions (v7: key, v8: processDefinitionId). */
  processId: string;
  name?: string;
  version: number;
  versionTag?: string;
  resourceName?: string;
  deploymentId?: string;
  deployedAt?: string;
  suspended?: boolean;
  startable?: boolean;
  tenantId?: string;
  historyTimeToLive?: string;
}

export interface ProcessInstanceSummary {
  instanceKey: string;
  processId: string;
  definitionKey: string;
  version?: number;
  businessId?: string;
  state: InstanceState;
  startedAt?: string;
  endedAt?: string;
  hasIncident?: boolean;
  currentActivityId?: string;
  currentActivityName?: string;
  tenantId?: string;
}

export interface ActivityPosition {
  activityId: string;
  activityName?: string;
  activityType?: string;
  since?: string;
}

export interface IncidentRow {
  incidentKey: string;
  instanceKey: string;
  businessId?: string;
  processId?: string;
  definitionKey?: string;
  activityId?: string;
  activityName?: string;
  type?: string;
  message?: string;
  jobKey?: string;
  retriesLeft?: number;
  createdAt?: string;
  state: "open" | "resolved";
}

export interface UserTaskRow {
  taskKey: string;
  name?: string;
  instanceKey: string;
  elementId?: string;
  assignee?: string;
  candidateGroups?: string[];
  createdAt?: string;
  dueAt?: string;
  followUpAt?: string;
  priority?: number;
  formKey?: string;
}

export interface VariableRow {
  name: string;
  value: unknown;
  type?: string;
  scopeKey?: string;
  truncated?: boolean;
}

export interface HistoryRow {
  at?: string;
  kind: string;
  activityId?: string;
  activityName?: string;
  detail?: string;
}

export interface DeploymentRow {
  deploymentId: string;
  name?: string;
  deployedAt?: string;
  source?: string;
  tenantId?: string;
  resources: Array<{ name: string; type?: string }>;
  definitions: Array<{ processId: string; definitionKey: string; version: number }>;
}

export interface InstanceQuery {
  businessId?: string;
  processId?: string;
  definitionKey?: string;
  state?: InstanceState | "any";
  startedAfter?: string;
  startedBefore?: string;
  variables?: Array<{ name: string; value: string }>;
  limit: number;
  offset: number;
  sort?: "started_desc" | "started_asc";
}

export interface Capabilities {
  /** How a business id is stored: natively as businessKey (v7), natively as businessId (v8 >= 8.10), or as a variable (v8 < 8.10). */
  businessId: "businessKey" | "businessId" | "variable";
  history: boolean;
  tenants: boolean;
  batchOperations: boolean;
  incidentRetry: boolean;
  deploymentList: boolean;
  notes: string[];
}

export interface DeployResult {
  deploymentId: string;
  definitions: Array<{ processId: string; definitionKey: string; version: number; resourceName?: string }>;
  notes: string[];
}

export interface StartResult {
  instanceKey: string;
  businessId?: string;
  state?: InstanceState;
  startedAt?: string;
  notes: string[];
}

export interface ResolveResult {
  affected: Array<{ incidentKey?: string; instanceKey: string; activityId?: string; jobKey?: string; action: "retried" | "cancelled" }>;
  batchOperationKey?: string;
  notes: string[];
}

/** A list result with the upstream total when the engine reports one. */
export interface Listed<T> {
  items: T[];
  total?: number;
  notes?: string[];
}
