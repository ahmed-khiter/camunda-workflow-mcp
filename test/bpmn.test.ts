import { describe, expect, it } from "vitest";
import { buildBpmn, validateSpec, type BuildSpec } from "../src/bpmn/build.js";

const baseSpec: BuildSpec = {
  processId: "order-approval",
  name: "Order approval",
  elements: [
    { id: "start", type: "startEvent", name: "Order received" },
    { id: "review", type: "userTask", name: "Review order", assignee: "demo", candidateGroups: ["sales"] },
    { id: "charge", type: "serviceTask", name: "Charge card", jobType: "charge-card" },
    { id: "end", type: "endEvent", name: "Done" },
  ],
  flows: [
    { from: "start", to: "review" },
    { from: "review", to: "charge" },
    { from: "charge", to: "end" },
  ],
};

const c7 = { version: "7" as const, historyTimeToLive: 180 };
const c8 = { version: "8" as const, historyTimeToLive: 180 };

describe("Camunda 7 output", () => {
  const result = buildBpmn(baseSpec, c7);

  it("is valid", () => {
    expect(result.valid).toBe(true);
    expect(result.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  });

  it("emits historyTimeToLive, which Camunda 7 requires at deploy time", () => {
    expect(result.bpmnXml).toContain('camunda:historyTimeToLive="180"');
  });

  it("turns a service task into an external task with a topic", () => {
    expect(result.bpmnXml).toContain('camunda:type="external"');
    expect(result.bpmnXml).toContain('camunda:topic="charge-card"');
  });

  it("writes assignee and candidate groups on the user task", () => {
    expect(result.bpmnXml).toContain('camunda:assignee="demo"');
    expect(result.bpmnXml).toContain('camunda:candidateGroups="sales"');
  });

  it("includes diagram layout so the file opens as a picture", () => {
    expect(result.bpmnXml).toContain("bpmndi:BPMNDiagram");
    expect(result.bpmnXml).toContain("dc:Bounds");
  });

  it("warns that retries do nothing on Camunda 7", () => {
    const withRetries = buildBpmn({ ...baseSpec, elements: baseSpec.elements.map((element) => (element.id === "charge" ? { ...element, retries: 5 } : element)) }, c7);
    expect(withRetries.issues.some((issue) => issue.code === "RETRIES_IGNORED_ON_7")).toBe(true);
  });
});

describe("Camunda 8 output", () => {
  const result = buildBpmn(baseSpec, c8);

  it("is valid and uses the zeebe namespace", () => {
    expect(result.valid).toBe(true);
    expect(result.bpmnXml).toContain("xmlns:zeebe=");
    expect(result.bpmnXml).not.toContain("camunda:historyTimeToLive");
  });

  it("turns a service task into a zeebe task definition", () => {
    expect(result.bpmnXml).toContain('<zeebe:taskDefinition type="charge-card"');
  });

  it("writes assignment through zeebe:assignmentDefinition", () => {
    expect(result.bpmnXml).toContain("<zeebe:assignmentDefinition");
    expect(result.bpmnXml).toContain('assignee="demo"');
    expect(result.bpmnXml).toContain('candidateGroups="sales"');
  });

  it("carries task retries when given", () => {
    const withRetries = buildBpmn({ ...baseSpec, elements: baseSpec.elements.map((element) => (element.id === "charge" ? { ...element, retries: 5 } : element)) }, c8);
    expect(withRetries.bpmnXml).toContain('retries="5"');
  });
});

describe("validation refuses what would fail at deploy time", () => {
  const codes = (spec: BuildSpec, options = c7) => validateSpec(spec, options).filter((issue) => issue.severity === "error").map((issue) => issue.code);

  it("a service task without a job type", () => {
    const spec: BuildSpec = {
      processId: "p",
      name: "P",
      elements: [
        { id: "start", type: "startEvent" },
        { id: "work", type: "serviceTask", name: "Work" },
        { id: "end", type: "endEvent" },
      ],
      flows: [
        { from: "start", to: "work" },
        { from: "work", to: "end" },
      ],
    };
    expect(codes(spec)).toContain("SERVICE_TASK_WITHOUT_JOB_TYPE");
  });

  it("two start events", () => {
    const spec: BuildSpec = {
      ...baseSpec,
      elements: [...baseSpec.elements, { id: "start2", type: "startEvent" }],
      flows: [...baseSpec.flows, { from: "start2", to: "end" }],
    };
    expect(codes(spec)).toContain("MULTIPLE_START_EVENTS");
  });

  it("an unreachable element", () => {
    const spec: BuildSpec = {
      ...baseSpec,
      elements: [...baseSpec.elements, { id: "orphan", type: "userTask", assignee: "x" }],
    };
    expect(codes(spec)).toContain("UNREACHABLE_ELEMENT");
  });

  it("a gateway branch without a condition", () => {
    const spec: BuildSpec = {
      processId: "p",
      name: "P",
      elements: [
        { id: "start", type: "startEvent" },
        { id: "gw", type: "exclusiveGateway" },
        { id: "a", type: "userTask", assignee: "x" },
        { id: "b", type: "userTask", assignee: "y" },
        { id: "end", type: "endEvent" },
      ],
      flows: [
        { from: "start", to: "gw" },
        { from: "gw", to: "a", condition: "${amount > 100}" },
        { from: "gw", to: "b" },
        { from: "a", to: "end" },
        { from: "b", to: "end" },
      ],
    };
    // One branch has a condition, the other does not: that is legal.
    expect(codes(spec)).not.toContain("GATEWAY_BRANCH_WITHOUT_CONDITION");

    const noConditions = { ...spec, flows: spec.flows.map((flow) => ({ ...flow, condition: undefined })) };
    expect(codes(noConditions)).toContain("GATEWAY_BRANCH_WITHOUT_CONDITION");
  });

  it("a boundary event attached to nothing", () => {
    const spec: BuildSpec = {
      ...baseSpec,
      elements: [...baseSpec.elements, { id: "timeout", type: "boundaryEvent", eventDefinition: { type: "timer", timer: { duration: "PT1H" } } }],
      flows: [...baseSpec.flows, { from: "timeout", to: "end" }],
    };
    expect(codes(spec)).toContain("BOUNDARY_WITHOUT_HOST");
  });

  it("an invalid process id", () => {
    expect(codes({ ...baseSpec, processId: "9 bad id" })).toContain("INVALID_PROCESS_ID");
  });

  it("duplicate element ids", () => {
    const spec: BuildSpec = { ...baseSpec, elements: [...baseSpec.elements, { id: "review", type: "userTask" }] };
    expect(codes(spec)).toContain("DUPLICATE_ELEMENT_ID");
  });

  it("a timer event with no timer", () => {
    const spec: BuildSpec = {
      processId: "p",
      name: "P",
      elements: [
        { id: "start", type: "startEvent" },
        { id: "wait", type: "intermediateCatchEvent", eventDefinition: { type: "timer" } },
        { id: "end", type: "endEvent" },
      ],
      flows: [
        { from: "start", to: "wait" },
        { from: "wait", to: "end" },
      ],
    };
    expect(codes(spec)).toContain("TIMER_WITHOUT_DEFINITION");
  });
});

describe("XML shape", () => {
  it("is well formed enough to parse: every opened process tag is closed", () => {
    const { bpmnXml } = buildBpmn(baseSpec, c7);
    const opens = (bpmnXml.match(/<bpmn:process\b/g) ?? []).length;
    const closes = (bpmnXml.match(/<\/bpmn:process>/g) ?? []).length;
    expect(opens).toBe(1);
    expect(closes).toBe(1);
    // Self-closing and paired elements must balance for the types we emit.
    for (const tag of ["bpmn:userTask", "bpmn:serviceTask", "bpmn:sequenceFlow"]) {
      const open = (bpmnXml.match(new RegExp(`<${tag}\\b[^>]*[^/]>`, "g")) ?? []).length;
      const close = (bpmnXml.match(new RegExp(`</${tag}>`, "g")) ?? []).length;
      expect(open).toBe(close);
    }
  });

  it("escapes user text", () => {
    const { bpmnXml } = buildBpmn({ ...baseSpec, name: 'Order <approval> & "review"' }, c7);
    expect(bpmnXml).toContain("&lt;approval&gt;");
    expect(bpmnXml).toContain("&amp;");
    expect(bpmnXml).not.toContain('<approval>');
  });
});
