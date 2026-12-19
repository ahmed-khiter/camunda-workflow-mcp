/**
 * BPMN generation and validation.
 *
 * The model supplies a structured description; this module owns the XML. That
 * split is the whole point: generated XML is version-correct by construction
 * (Camunda 7 uses `camunda:` attributes, Camunda 8 uses `zeebe:` extensions),
 * layout is included so the file opens in Modeler/Cockpit, and a validation
 * pass runs before anything is deployed.
 *
 * One rule here exists because a real Camunda 7.22 engine rejected the file
 * without it: `camunda:historyTimeToLive` is mandatory on deploy.
 */

export type ElementType =
  | "startEvent"
  | "endEvent"
  | "userTask"
  | "serviceTask"
  | "scriptTask"
  | "businessRuleTask"
  | "sendTask"
  | "receiveTask"
  | "manualTask"
  | "exclusiveGateway"
  | "parallelGateway"
  | "inclusiveGateway"
  | "eventBasedGateway"
  | "subProcess"
  | "callActivity"
  | "intermediateCatchEvent"
  | "intermediateThrowEvent"
  | "boundaryEvent";

export interface EventDefinition {
  type: "timer" | "message" | "signal" | "error" | "escalation" | "terminate";
  timer?: { duration?: string; date?: string; cycle?: string };
  name?: string;
  code?: string;
}

export interface SpecElement {
  id: string;
  type: ElementType;
  name?: string;
  assignee?: string;
  candidateGroups?: string[];
  formKey?: string;
  /** Camunda 8 task definition type / Camunda 7 external task topic. */
  jobType?: string;
  retries?: number;
  /** Required for scriptTask: the inline script body. */
  script?: string;
  /** Script language for scriptTask. Default javascript. */
  scriptFormat?: string;
  calledElement?: string;
  /** For boundary events: the activity this event is attached to. */
  attachedTo?: string;
  cancelActivity?: boolean;
  eventDefinition?: EventDefinition;
  documentation?: string;
}

export interface SpecFlow {
  id?: string;
  from: string;
  to: string;
  condition?: string;
  name?: string;
}

export interface BuildSpec {
  processId: string;
  name: string;
  documentation?: string;
  elements: SpecElement[];
  flows: SpecFlow[];
}

export interface Issue {
  severity: "error" | "warning";
  code: string;
  elementId?: string;
  message: string;
  hint?: string;
}

export interface BuildResult {
  bpmnXml: string;
  valid: boolean;
  issues: Issue[];
  elementIds: string[];
}

export interface BuildOptions {
  version: "7" | "8";
  /** Camunda 7 only: emitted as camunda:historyTimeToLive. */
  historyTimeToLive: number;
}

const ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const EVENT_TYPES = new Set<ElementType>(["startEvent", "endEvent", "intermediateCatchEvent", "intermediateThrowEvent", "boundaryEvent"]);
const GATEWAY_TYPES = new Set<ElementType>(["exclusiveGateway", "parallelGateway", "inclusiveGateway", "eventBasedGateway"]);
const TASK_TYPES = new Set<ElementType>(["userTask", "serviceTask", "scriptTask", "businessRuleTask", "sendTask", "receiveTask", "manualTask", "callActivity", "subProcess"]);

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function validateSpec(spec: BuildSpec, options: BuildOptions): Issue[] {
  const issues: Issue[] = [];
  const add = (severity: Issue["severity"], code: string, message: string, elementId?: string, hint?: string) =>
    issues.push({ severity, code, message, ...(elementId ? { elementId } : {}), ...(hint ? { hint } : {}) });

  if (!ID_PATTERN.test(spec.processId)) {
    add("error", "INVALID_PROCESS_ID", `processId "${spec.processId}" is not a valid BPMN id.`, undefined, "Use letters, digits, underscores or dashes, starting with a letter or underscore.");
  }
  if (!spec.name || spec.name.trim().length === 0) {
    add("error", "MISSING_PROCESS_NAME", "The process needs a name; it is what a human sees in Cockpit/Tasklist.");
  }
  if (spec.elements.length === 0) {
    add("error", "EMPTY_PROCESS", "The process has no elements.");
    return issues;
  }

  const byId = new Map<string, SpecElement>();
  for (const element of spec.elements) {
    if (!ID_PATTERN.test(element.id)) {
      add("error", "INVALID_ELEMENT_ID", `Element id "${element.id}" is not a valid BPMN id.`, element.id, "Letters, digits, underscores or dashes; must not start with a digit.");
    }
    if (byId.has(element.id)) {
      add("error", "DUPLICATE_ELEMENT_ID", `Element id "${element.id}" is used more than once.`, element.id);
    }
    byId.set(element.id, element);
  }

  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  for (const flow of spec.flows) {
    if (!byId.has(flow.from)) add("error", "UNKNOWN_FLOW_SOURCE", `A flow starts at "${flow.from}", which is not a declared element.`, flow.from);
    if (!byId.has(flow.to)) add("error", "UNKNOWN_FLOW_TARGET", `A flow ends at "${flow.to}", which is not a declared element.`, flow.to);
    outgoing.set(flow.from, (outgoing.get(flow.from) ?? 0) + 1);
    incoming.set(flow.to, (incoming.get(flow.to) ?? 0) + 1);
  }

  const starts = spec.elements.filter((element) => element.type === "startEvent");
  if (starts.length === 0) add("error", "NO_START_EVENT", "A process needs exactly one start event.");
  if (starts.length > 1) add("error", "MULTIPLE_START_EVENTS", `Found ${starts.length} start events; a process may have only one.`, starts[1]?.id);
  const start = starts[0];
  if (start && (incoming.get(start.id) ?? 0) > 0) {
    add("error", "START_HAS_INCOMING", "The start event cannot have an incoming flow.", start.id);
  }

  for (const element of spec.elements) {
    const inCount = incoming.get(element.id) ?? 0;
    const outCount = outgoing.get(element.id) ?? 0;
    if (element.type !== "startEvent" && element.type !== "boundaryEvent" && inCount === 0) {
      add("error", "NO_INCOMING_FLOW", `"${element.id}" has no incoming flow, so it can never be reached.`, element.id);
    }
    if (element.type !== "endEvent" && element.type !== "boundaryEvent" && outCount === 0) {
      add("error", "NO_OUTGOING_FLOW", `"${element.id}" has no outgoing flow, so the token would stop there.`, element.id, "Add an end event or a flow to the next step.");
    }
    if (element.type === "boundaryEvent") {
      if (!element.attachedTo) {
        add("error", "BOUNDARY_WITHOUT_HOST", `Boundary event "${element.id}" must name the activity it is attached to in attachedTo.`, element.id);
      } else if (!byId.has(element.attachedTo)) {
        add("error", "BOUNDARY_HOST_UNKNOWN", `Boundary event "${element.id}" is attached to "${element.attachedTo}", which is not a declared element.`, element.id);
      }
      if (!element.eventDefinition) {
        add("error", "BOUNDARY_WITHOUT_DEFINITION", `Boundary event "${element.id}" needs an eventDefinition (timer, message, signal or error).`, element.id);
      }
    }
    if (element.type === "serviceTask" && !element.jobType) {
      add(
        "error",
        "SERVICE_TASK_WITHOUT_JOB_TYPE",
        `Service task "${element.id}" has no jobType, so no worker can pick it up.`,
        element.id,
        options.version === "7" ? "On Camunda 7 this becomes camunda:type=\"external\" with a topic." : "On Camunda 8 this becomes zeebe:taskDefinition type.",
      );
    }
    if (element.type === "scriptTask") {
      if (!element.script || element.script.trim().length === 0) {
        add("error", "SCRIPT_TASK_WITHOUT_SCRIPT", `Script task "${element.id}" has no script, so the engine has nothing to run.`, element.id, "Add script (and optionally scriptFormat).");
      }
      if (options.version === "8") {
        add(
          "error",
          "SCRIPT_TASK_ON_CAMUNDA_8",
          `Script task "${element.id}" will not run on Camunda 8, which has no inline script tasks in the deployed model this server emits.`,
          element.id,
          "Use a serviceTask with a jobType and let a worker run the script.",
        );
      }
    }
    if (element.type === "userTask" && !element.assignee && (!element.candidateGroups || element.candidateGroups.length === 0)) {
      add("warning", "USER_TASK_UNASSIGNED", `User task "${element.id}" has no assignee and no candidate groups, so nobody will see it in their task list.`, element.id);
    }
    if (element.type === "callActivity" && !element.calledElement) {
      add("error", "CALL_ACTIVITY_WITHOUT_PROCESS", `Call activity "${element.id}" needs calledElement.`, element.id);
    }
    if (element.retries !== undefined && options.version === "7") {
      add("warning", "RETRIES_IGNORED_ON_7", `retries on "${element.id}" has no effect on Camunda 7 and was dropped.`, element.id);
    }
    if (element.eventDefinition?.type === "timer" && !element.eventDefinition.timer) {
      add("error", "TIMER_WITHOUT_DEFINITION", `Timer event "${element.id}" needs timer.duration, timer.date or timer.cycle.`, element.id);
    }
    if (GATEWAY_TYPES.has(element.type) && outCount > 1 && element.type !== "parallelGateway" && element.type !== "eventBasedGateway") {
      const conditional = spec.flows.filter((flow) => flow.from === element.id && flow.condition && flow.condition.trim().length > 0).length;
      if (conditional < outCount - 1) {
        add(
          "error",
          "GATEWAY_BRANCH_WITHOUT_CONDITION",
          `Gateway "${element.id}" has ${outCount} outgoing flows but only ${conditional} conditions.`,
          element.id,
          "Give every branch but one a condition, or the engine cannot decide where to go.",
        );
      }
    }
  }

  // Reachability from the start event.
  if (start) {
    const reachable = new Set<string>([start.id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const flow of spec.flows) {
        if (reachable.has(flow.from) && !reachable.has(flow.to)) {
          reachable.add(flow.to);
          grew = true;
        }
      }
    }
    for (const element of spec.elements) {
      if (!reachable.has(element.id)) {
        add("error", "UNREACHABLE_ELEMENT", `"${element.id}" cannot be reached from the start event.`, element.id);
      }
    }
  }

  return issues;
}

export function buildBpmn(spec: BuildSpec, options: BuildOptions): BuildResult {
  const issues = validateSpec(spec, options);
  const valid = issues.every((issue) => issue.severity !== "error");

  const isV8 = options.version === "8";
  const byId = new Map(spec.elements.map((element) => [element.id, element]));
  const messages = spec.elements.filter((element) => element.eventDefinition?.type === "message");
  const signals = spec.elements.filter((element) => element.eventDefinition?.type === "signal");
  const errors = spec.elements.filter((element) => element.eventDefinition?.type === "error");

  // Left-to-right layout: enough for a readable diagram without a layout engine.
  const order = layoutOrder(spec);
  const positions = new Map<string, { x: number; y: number; w: number; h: number }>();
  let x = 150;
  const y = 100;
  for (const elementId of order) {
    const element = byId.get(elementId);
    if (!element) continue;
    const size = elementSize(element.type);
    positions.set(elementId, { x, y: y + (80 - size.h) / 2, ...size });
    x += size.w + 60;
  }

  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    isV8
      ? '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" xmlns:modeler="http://camunda.org/schema/modeler/1.0" id="Definitions_1" targetNamespace="http://bpmn.io/schema/bpmn" exporter="camunda-workflow-mcp" exporterVersion="0.1.0" modeler:executionPlatform="Camunda Cloud">'
      : '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" id="Definitions_1" targetNamespace="http://bpmn.io/schema/bpmn" exporter="camunda-workflow-mcp" exporterVersion="0.1.0">',
  );

  for (const element of messages) {
    lines.push(`  <bpmn:message id="Message_${escapeXml(element.id)}" name="${escapeXml(element.eventDefinition?.name ?? element.id)}" />`);
  }
  for (const element of signals) {
    lines.push(`  <bpmn:signal id="Signal_${escapeXml(element.id)}" name="${escapeXml(element.eventDefinition?.name ?? element.id)}" />`);
  }
  for (const element of errors) {
    lines.push(`  <bpmn:error id="Error_${escapeXml(element.id)}" name="${escapeXml(element.eventDefinition?.name ?? element.id)}" errorCode="${escapeXml(element.eventDefinition?.code ?? element.id)}" />`);
  }

  const ttl = isV8 ? "" : ` camunda:historyTimeToLive="${options.historyTimeToLive}"`;
  lines.push(`  <bpmn:process id="${escapeXml(spec.processId)}" name="${escapeXml(spec.name)}" isExecutable="true"${ttl}>`);
  if (spec.documentation) lines.push(`    <bpmn:documentation>${escapeXml(spec.documentation)}</bpmn:documentation>`);

  for (const element of spec.elements) {
    const incoming = spec.flows.filter((flow) => flow.to === element.id);
    const outgoing = spec.flows.filter((flow) => flow.from === element.id);
    const tag = `bpmn:${element.type}`;
    const attrs: string[] = [`id="${escapeXml(element.id)}"`];
    if (element.name) attrs.push(`name="${escapeXml(element.name)}"`);

    if (!isV8) {
      if (element.type === "userTask") {
        if (element.assignee) attrs.push(`camunda:assignee="${escapeXml(element.assignee)}"`);
        if (element.candidateGroups?.length) attrs.push(`camunda:candidateGroups="${escapeXml(element.candidateGroups.join(","))}"`);
        if (element.formKey) attrs.push(`camunda:formKey="${escapeXml(element.formKey)}"`);
      }
      if (element.type === "serviceTask" && element.jobType) {
        attrs.push('camunda:type="external"', `camunda:topic="${escapeXml(element.jobType)}"`);
      }
    }
    if (element.type === "callActivity" && element.calledElement) attrs.push(`calledElement="${escapeXml(element.calledElement)}"`);
    if (element.type === "boundaryEvent") {
      attrs.push(`attachedToRef="${escapeXml(element.attachedTo ?? "")}"`);
      if (element.cancelActivity === false) attrs.push('cancelActivity="false"');
    }
    if (element.type === "subProcess") attrs.push('triggeredByEvent="false"');

    if (element.type === "scriptTask") {
      // Without scriptFormat and a body, Camunda 7 rejects the model at deploy.
      attrs.push(`scriptFormat="${escapeXml(element.scriptFormat ?? "javascript")}"`);
    }

    const children: string[] = [];
    if (element.documentation) children.push(`      <bpmn:documentation>${escapeXml(element.documentation)}</bpmn:documentation>`);
    if (element.type === "scriptTask" && element.script) children.push(`      <bpmn:script>${escapeXml(element.script)}</bpmn:script>`);
    for (const flow of incoming) children.push(`      <bpmn:incoming>${escapeXml(flow.id ?? flowName(flow))}</bpmn:incoming>`);
    for (const flow of outgoing) children.push(`      <bpmn:outgoing>${escapeXml(flow.id ?? flowName(flow))}</bpmn:outgoing>`);

    const eventXml = eventDefinitionXml(element, isV8);
    if (eventXml) children.push(eventXml);

    const extensions = isV8 ? zeebeExtensions(element) : "";
    if (extensions) children.push(extensions);

    if (children.length === 0) {
      lines.push(`    <${tag} ${attrs.join(" ")} />`);
    } else {
      lines.push(`    <${tag} ${attrs.join(" ")}>`);
      lines.push(...children);
      lines.push(`    </${tag}>`);
    }
  }

  spec.flows.forEach((flow, index) => {
    const id = flow.id ?? flowName(flow, index);
    const attrs = [`id="${escapeXml(id)}"`, `sourceRef="${escapeXml(flow.from)}"`, `targetRef="${escapeXml(flow.to)}"`];
    if (flow.name) attrs.push(`name="${escapeXml(flow.name)}"`);
    if (flow.condition) {
      lines.push(`    <bpmn:sequenceFlow ${attrs.join(" ")}>`);
      lines.push(`      <bpmn:conditionExpression xsi:type="bpmn:tFormalExpression" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">${escapeXml(flow.condition)}</bpmn:conditionExpression>`);
      lines.push("    </bpmn:sequenceFlow>");
    } else {
      lines.push(`    <bpmn:sequenceFlow ${attrs.join(" ")} />`);
    }
  });

  lines.push("  </bpmn:process>");

  // Diagram interchange so the file opens as a picture, not a text blob.
  lines.push('  <bpmndi:BPMNDiagram id="BPMNDiagram_1">');
  lines.push(`    <bpmndi:BPMNPlane id="BPMNPlane_1" bpmnElement="${escapeXml(spec.processId)}">`);
  for (const element of spec.elements) {
    const position = positions.get(element.id);
    if (!position) continue;
    lines.push(`      <bpmndi:BPMNShape id="${escapeXml(element.id)}_di" bpmnElement="${escapeXml(element.id)}"><dc:Bounds x="${position.x}" y="${position.y}" width="${position.w}" height="${position.h}" /></bpmndi:BPMNShape>`);
  }
  spec.flows.forEach((flow, index) => {
    const from = positions.get(flow.from);
    const to = positions.get(flow.to);
    const id = flow.id ?? flowName(flow, index);
    if (!from || !to) return;
    lines.push(
      `      <bpmndi:BPMNEdge id="${escapeXml(id)}_di" bpmnElement="${escapeXml(id)}"><di:waypoint x="${from.x + from.w}" y="${from.y + from.h / 2}" /><di:waypoint x="${to.x}" y="${to.y + to.h / 2}" /></bpmndi:BPMNEdge>`,
    );
  });
  lines.push("    </bpmndi:BPMNPlane>");
  lines.push("  </bpmndi:BPMNDiagram>");
  lines.push("</bpmn:definitions>");

  return { bpmnXml: lines.join("\n"), valid, issues, elementIds: spec.elements.map((element) => element.id) };
}

function flowName(flow: SpecFlow, index = 0): string {
  return `Flow_${flow.from}_${flow.to}_${index}`;
}

function elementSize(type: ElementType): { w: number; h: number } {
  if (EVENT_TYPES.has(type)) return { w: 36, h: 36 };
  if (GATEWAY_TYPES.has(type)) return { w: 50, h: 50 };
  if (type === "subProcess") return { w: 350, h: 200 };
  return { w: 100, h: 80 };
}

/** Simple breadth-first order from the start event, then anything unreachable. */
function layoutOrder(spec: BuildSpec): string[] {
  const start = spec.elements.find((element) => element.type === "startEvent")?.id;
  const seen = new Set<string>();
  const order: string[] = [];
  const queue = start ? [start] : [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    for (const flow of spec.flows) if (flow.from === id) queue.push(flow.to);
  }
  for (const element of spec.elements) if (!seen.has(element.id)) order.push(element.id);
  return order;
}

function eventDefinitionXml(element: SpecElement, isV8: boolean): string {
  const definition = element.eventDefinition;
  if (!definition) return "";
  switch (definition.type) {
    case "timer": {
      const timer = definition.timer ?? {};
      const inner = timer.duration
        ? `<bpmn:timeDuration>${escapeXml(timer.duration)}</bpmn:timeDuration>`
        : timer.date
          ? `<bpmn:timeDate>${escapeXml(timer.date)}</bpmn:timeDate>`
          : `<bpmn:timeCycle>${escapeXml(timer.cycle ?? "R/PT1H")}</bpmn:timeCycle>`;
      return `      <bpmn:timerEventDefinition>${inner}</bpmn:timerEventDefinition>`;
    }
    case "message":
      return `      <bpmn:messageEventDefinition messageRef="Message_${escapeXml(element.id)}" />`;
    case "signal":
      return `      <bpmn:signalEventDefinition signalRef="Signal_${escapeXml(element.id)}" />`;
    case "error":
      return `      <bpmn:errorEventDefinition errorRef="Error_${escapeXml(element.id)}" />`;
    case "escalation":
      return `      <bpmn:escalationEventDefinition escalationRef="Escalation_${escapeXml(element.id)}" />`;
    case "terminate":
      return isV8 ? "      <bpmn:terminateEventDefinition />" : "      <bpmn:terminateEventDefinition />";
  }
}

function zeebeExtensions(element: SpecElement): string {
  const parts: string[] = [];
  if (element.type === "userTask" && (element.assignee || element.candidateGroups?.length)) {
    const attrs = [
      element.assignee ? `assignee="${escapeXml(element.assignee)}"` : "",
      element.candidateGroups?.length ? `candidateGroups="${escapeXml(element.candidateGroups.join(","))}"` : "",
    ].filter(Boolean);
    parts.push(`        <zeebe:assignmentDefinition ${attrs.join(" ")} />`);
  }
  if (element.type === "userTask" && element.formKey) {
    parts.push(`        <zeebe:formDefinition formId="${escapeXml(element.formKey)}" />`);
  }
  if (element.type === "serviceTask" && element.jobType) {
    const retries = element.retries !== undefined ? ` retries="${element.retries}"` : "";
    parts.push(`        <zeebe:taskDefinition type="${escapeXml(element.jobType)}"${retries} />`);
  }
  if (parts.length === 0) return "";
  return ["      <bpmn:extensionElements>", ...parts, "      </bpmn:extensionElements>"].join("\n");
}
