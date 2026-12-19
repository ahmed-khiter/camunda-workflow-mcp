import { describe, expect, it } from "vitest";
import { CamundaHttp } from "../src/core/http.js";
import { Camunda7Adapter } from "../src/adapters/v7.js";
import type { CamundaConfig } from "../src/core/config.js";

/**
 * Contract tests for the Camunda 7 adapter.
 *
 * These pin the *request shape* against a stub, because Camunda 7 ignores
 * unknown query parameters instead of rejecting them: a wrong parameter name
 * does not fail, it silently returns everything. The behaviours that need a
 * real engine (a finished instance actually being found) are covered by
 * scripts/live-check.mjs against Camunda 7.22.
 */

interface Call {
  url: string;
  method: string;
  body?: unknown;
}

const config: CamundaConfig = {
  baseUrl: "http://stub.invalid",
  version: "7",
  auth: { mode: "none" },
  businessIdVariable: "businessKey",
  tenantAllowlist: [],
  mode: "read-write",
  auditLog: false,
  timeoutMs: 5000,
  maxResults: 20,
  hardMaxResults: 200,
  historyTimeToLive: 180,
};

const calls: Call[] = [];

function stub(routes: Record<string, unknown>): Camunda7Adapter {
  calls.length = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const key = `${init?.method ?? "GET"} ${url.pathname.replace("/engine-rest", "")}`;
    calls.push({ url: url.toString(), method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    const match = routes[key];
    const payload = typeof match === "function" ? (match as () => unknown)() : (match ?? []);
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return new Camunda7Adapter(new CamundaHttp(config, "http://stub.invalid/engine-rest", fetchImpl));
}

const finished = (businessKey: string, id = "pi-1") => ({
  id,
  processDefinitionId: "order-approval:3:abc",
  processDefinitionKey: "order-approval",
  businessKey,
  startTime: "2026-12-17T10:00:00.000Z",
  endTime: "2026-12-17T10:05:00.000Z",
  state: "COMPLETED",
  deleteReason: null,
});

describe("business id filtering", () => {
  it("uses processInstanceBusinessKey on the history query", async () => {
    const adapter = stub({ "GET /history/process-instance": [finished("ORDER-1")] });
    const result = await adapter.listInstances({ businessId: "ORDER-1", state: "completed", limit: 20, offset: 0 });
    const url = new URL(calls[0].url);
    // `businessKey` is not a history parameter: Camunda 7 ignores it and returns
    // every finished instance, which looks like a match to the caller.
    expect(url.searchParams.get("processInstanceBusinessKey")).toBe("ORDER-1");
    expect(url.searchParams.has("businessKey")).toBe(false);
    expect(result.items).toHaveLength(1);
  });

  it("refuses rows the engine returned without applying the filter", async () => {
    const adapter = stub({ "GET /history/process-instance": [finished("SOMEONE-ELSE")] });
    await expect(adapter.listInstances({ businessId: "ORDER-1", state: "completed", limit: 20, offset: 0 })).rejects.toMatchObject({
      code: "UPSTREAM_ERROR",
    });
  });

  it("also refuses unfiltered rows on the runtime query", async () => {
    const adapter = stub({
      "POST /process-instance": [{ id: "pi-9", definitionId: "order-approval:3:abc", businessKey: "OTHER", ended: false }],
      "GET /process-instance/pi-9/activity-instances": { activityId: "order-approval" },
    });
    await expect(adapter.listInstances({ businessId: "ORDER-1", state: "active", limit: 20, offset: 0 })).rejects.toMatchObject({
      code: "UPSTREAM_ERROR",
    });
  });
});

describe('state "any"', () => {
  it("asks runtime and history, because runtime alone cannot see finished instances", async () => {
    const adapter = stub({
      "POST /process-instance": [{ id: "pi-run", definitionId: "order-approval:3:abc", businessKey: "ORDER-2", ended: false }],
      "GET /process-instance/pi-run/activity-instances": { activityId: "review" },
      "GET /history/process-instance": (() => {
        const seen: string[] = [];
        return () => {
          // The adapter calls history once per state; answer accordingly.
          const call = calls.filter((entry) => entry.url.includes("/history/process-instance")).length;
          return call <= 1 ? [finished("ORDER-2", "pi-done")] : [];
        };
      })(),
    });
    const result = await adapter.listInstances({ businessId: "ORDER-2", state: "any", limit: 20, offset: 0 });
    const paths = calls.map((entry) => `${entry.method} ${new URL(entry.url).pathname.replace("/engine-rest", "")}`);
    expect(paths).toContain("POST /process-instance");
    expect(paths.filter((path) => path === "GET /history/process-instance")).toHaveLength(2);
    expect(result.items.map((item) => item.instanceKey).sort()).toEqual(["pi-done", "pi-run"]);
  });

  it("returns a finished instance for state any instead of claiming it does not exist", async () => {
    const adapter = stub({
      "POST /process-instance": [],
      "GET /history/process-instance": [finished("ORDER-3", "pi-gone")],
    });
    const result = await adapter.listInstances({ businessId: "ORDER-3", state: "any", limit: 20, offset: 0 });
    expect(result.items.map((item) => item.instanceKey)).toEqual(["pi-gone"]);
  });
});

describe("incidents", () => {
  it("uses processDefinitionKeyIn, the only key filter GET /incident has", async () => {
    const adapter = stub({ "GET /incident": [] });
    await adapter.listIncidents({ processId: "order-approval", state: "open", since: "2026-12-17T00:00:00.000Z", limit: 20, offset: 0 });
    const url = new URL(calls[0].url);
    expect(url.searchParams.get("processDefinitionKeyIn")).toBe("order-approval");
    expect(url.searchParams.has("processDefinitionKey")).toBe(false);
    expect(url.searchParams.get("incidentTimestampAfter")).toBe("2026-12-17T00:00:00.000Z");
  });
});

describe("user tasks", () => {
  it("asks the engine for unassigned tasks instead of filtering a page", async () => {
    const adapter = stub({ "GET /task": [{ id: "t1", name: "Review", taskDefinitionKey: "review", processInstanceId: "pi-1", created: "2026-12-17T10:00:00.000Z" }] });
    const result = await adapter.listUserTasks({ unassigned: true, limit: 20, offset: 0 });
    const url = new URL(calls[0].url);
    expect(url.searchParams.get("unassigned")).toBe("true");
    expect(result.items).toHaveLength(1);
  });
});

describe("deployment", () => {
  it("reports the process key, not the definition id, so start_instance can use it", async () => {
    const adapter = stub({
      "POST /deployment/create": {
        id: "dep-1",
        name: "order",
        deployedProcessDefinitions: {
          "order-approval:3:abc": { id: "order-approval:3:abc", key: "order-approval", version: 3, resource: "order.bpmn" },
        },
      },
    });
    const result = await adapter.deploy({ bpmnXml: "<definitions/>", fileName: "order.bpmn", duplicateFiltering: false });
    expect(result.deploymentId).toBe("dep-1");
    expect(result.definitions[0]).toMatchObject({ processId: "order-approval", definitionKey: "order-approval:3:abc", version: 3 });
  });
});
