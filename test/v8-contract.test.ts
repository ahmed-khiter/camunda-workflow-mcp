import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { CamundaHttp } from "../src/core/http.js";
import { Camunda8Adapter } from "../src/adapters/v8.js";
import { loadConfig } from "../src/core/config.js";

/**
 * Contract tests for the Camunda 8 adapter.
 *
 * Camunda 8 Run could not be started in this environment (it needs a cluster
 * with secondary storage and roughly 2 GB of RAM), so the adapter is exercised
 * against a stub that answers the documented /v2 endpoints. These tests prove
 * the request shape the adapter sends and the mapping it applies to the
 * documented responses. They do not prove that a real 8.x cluster behaves the
 * same; that is what scripts/live-check.mjs is for.
 */

interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

let server: Server;
let baseUrl: string;
const recorded: Recorded[] = [];
let topologyVersion = "8.11.0";

function respond(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body);
}

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      try {
        body = raw.length > 0 ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      recorded.push({ method: req.method ?? "", path: req.url ?? "", body });

      const path = req.url ?? "";
      if (path === "/v2/topology") {
        return respond(res, 200, { gatewayVersion: topologyVersion, brokers: [{ nodeId: 0, version: topologyVersion }] });
      }
      if (path === "/v2/process-definitions/search") {
        const requested = (body as { filter?: { processDefinitionId?: string } } | undefined)?.filter?.processDefinitionId;
        if (requested === "suspended-proc") {
          return respond(res, 200, { items: [{ processDefinitionKey: "2251799813686750", processDefinitionId: "suspended-proc", name: "Suspended", version: 1, state: "SUSPENDED" }], page: { totalItems: 1 } });
        }
        if (requested === "nostate-proc") {
          return respond(res, 200, { items: [{ processDefinitionKey: "2251799813686751", processDefinitionId: "nostate-proc", name: "No state", version: 1 }], page: { totalItems: 1 } });
        }
        return respond(res, 200, {
          items: [
            {
              processDefinitionKey: "2251799813686749",
              processDefinitionId: "order-approval",
              name: "Order approval",
              version: 3,
              versionTag: "v3",
              resourceName: "order-approval.bpmn",
              tenantId: "<default>",
              hasStartForm: false,
              state: "ACTIVE",
            },
          ],
          page: { totalItems: 1, start: 0, limit: 20 },
        });
      }
      if (path.startsWith("/v2/process-definitions/") && path.endsWith("/xml")) {
        // The gateway answers this endpoint as text/xml, not JSON.
        res.writeHead(200, { "Content-Type": "text/xml" });
        return res.end('<?xml version="1.0" encoding="UTF-8"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="order-approval"/>');
      }
      if (path.startsWith("/v2/process-definitions/")) {
        return respond(res, 200, {
          processDefinitionKey: "2251799813686749",
          processDefinitionId: "order-approval",
          name: "Order approval",
          version: 3,
          state: "ACTIVE",
          hasStartForm: false,
        });
      }
      if (path === "/v2/process-instances/search") {
        return respond(res, 200, {
          items: [
            {
              processInstanceKey: "2251799813685250",
              processDefinitionId: "order-approval",
              processDefinitionKey: "2251799813686749",
              processDefinitionVersion: 3,
              businessId: "ORDER-1001",
              state: "ACTIVE",
              startDate: "2026-12-17T21:00:00.000Z",
              hasIncident: false,
            },
          ],
          page: { totalItems: 1 },
        });
      }
      if (path === "/v2/element-instances/search") {
        return respond(res, 200, {
          items: [
            { elementInstanceKey: "1", elementId: "review", elementName: "Review order", type: "USER_TASK", state: "ACTIVE", startDate: "2026-12-17T21:01:00.000Z", processInstanceKey: "2251799813685250" },
          ],
          page: { totalItems: 1 },
        });
      }
      if (path === "/v2/process-instances") {
        return respond(res, 200, {
          processInstanceKey: "2251799813685251",
          processDefinitionId: "order-approval",
          processDefinitionKey: "2251799813686749",
          processDefinitionVersion: 3,
          tenantId: "<default>",
        });
      }
      if (path.startsWith("/v2/process-instances/") && path.endsWith("/cancellation")) {
        res.writeHead(204);
        return res.end();
      }
      if (path === "/v2/variables/search") {
        return respond(res, 200, {
          items: [{ name: "amount", value: "250", variableKey: "1", scopeKey: "2", processInstanceKey: "2251799813685250" }],
          page: { totalItems: 1 },
        });
      }
      if (path === "/v2/incidents/search") {
        return respond(res, 200, {
          items: [
            {
              incidentKey: "77",
              processInstanceKey: "2251799813685250",
              processDefinitionKey: "2251799813686749",
              elementId: "charge",
              errorType: "JOB_NO_RETRIES",
              errorMessage: "No retries left",
              jobKey: "99",
              creationTime: "2026-12-17T21:02:00.000Z",
              state: "ACTIVE",
            },
            {
              incidentKey: "78",
              processInstanceKey: "2251799813685250",
              processDefinitionKey: "2251799813686749",
              elementId: "charge",
              errorType: "JOB_NO_RETRIES",
              errorMessage: "No retries left",
              jobKey: "100",
              creationTime: "2026-12-17T20:00:00.000Z",
              state: "RESOLVED",
            },
          ],
          page: { totalItems: 1 },
        });
      }
      if (path === "/v2/user-tasks/search") {
        return respond(res, 200, {
          items: [
            {
              userTaskKey: "555",
              name: "Review order",
              state: "CREATED",
              assignee: "demo",
              candidateGroups: ["sales"],
              creationDate: "2026-12-17T21:01:00.000Z",
              elementId: "review",
              processInstanceKey: "2251799813685250",
              priority: 50,
            },
          ],
          page: { totalItems: 1 },
        });
      }
      if (path === "/v2/process-instances/incident-resolution") {
        return respond(res, 200, { batchOperationKey: "900" });
      }
      return respond(res, 404, { title: "not found", detail: `no stub for ${path}` });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function adapter(version = "8.11.0", businessIdVariable = "businessKey"): Camunda8Adapter {
  topologyVersion = version;
  const config = loadConfig({ CAMUNDA_BASE_URL: baseUrl, CAMUNDA_VERSION: "8", MCP_AUDIT_LOG: "false" } as NodeJS.ProcessEnv);
  return new Camunda8Adapter(new CamundaHttp(config, `${baseUrl}/v2`), businessIdVariable);
}

describe("version-dependent capabilities", () => {
  it("reports a native business id on 8.11", async () => {
    const capabilities = await adapter("8.11.0").capabilities();
    expect(capabilities.businessId).toBe("businessId");
    expect(capabilities.deploymentList).toBe(false);
  });

  it("falls back to a variable below 8.10 and says so", async () => {
    const capabilities = await adapter("8.8.5").capabilities();
    expect(capabilities.businessId).toBe("variable");
    expect(capabilities.notes.join(" ")).toMatch(/8\.8\.5/);
  });
});

describe("process definitions", () => {
  it("searches with the documented filter/page body", async () => {
    recorded.length = 0;
    const definitions = await adapter().listProcessDefinitions({ processId: "order-approval", latestOnly: true, includeSuspended: false, limit: 20, offset: 0, sort: "version_desc" });
    const call = recorded.find((entry) => entry.path === "/v2/process-definitions/search")!;
    expect(call.method).toBe("POST");
    // `state` is not part of ProcessDefinitionFilter on every supported 8.x and
    // Camunda 8 rejects unknown filter fields with a 400, so it must not be sent.
    expect((call.body as { filter: Record<string, unknown> }).filter).not.toHaveProperty("state");
    expect(call.body).toMatchObject({ filter: { processDefinitionId: "order-approval", isLatestVersion: true }, page: { from: 0, limit: 20 } });
    expect(definitions.items[0]).toMatchObject({ processId: "order-approval", definitionKey: "2251799813686749", version: 3, versionTag: "v3", startable: true });
  });

  it("uses `*` wildcards in `$like`, not SQL `%`", async () => {
    recorded.length = 0;
    await adapter().listProcessDefinitions({ nameContains: "order", latestOnly: false, includeSuspended: true, limit: 20, offset: 0, sort: "version_desc" });
    const call = recorded.find((entry) => entry.path === "/v2/process-definitions/search")!;
    expect((call.body as { filter: { name: { $like: string } } }).filter.name).toEqual({ $like: "*order*" });
  });

  it("filters suspended definitions itself instead of sending filter.state", async () => {
    const hidden = await adapter().listProcessDefinitions({ processId: "suspended-proc", latestOnly: false, includeSuspended: false, limit: 20, offset: 0, sort: "version_desc" });
    expect(hidden.items).toHaveLength(0);
    const shown = await adapter().listProcessDefinitions({ processId: "suspended-proc", latestOnly: false, includeSuspended: true, limit: 20, offset: 0, sort: "version_desc" });
    expect(shown.items[0]).toMatchObject({ processId: "suspended-proc", suspended: true, startable: false });
  });

  it("leaves startable unknown when the cluster reports no state", async () => {
    const result = await adapter().listProcessDefinitions({ processId: "nostate-proc", latestOnly: false, includeSuspended: true, limit: 20, offset: 0, sort: "version_desc" });
    // Reporting `false` here would make a startable process look blocked.
    expect(result.items[0].startable).toBeUndefined();
    expect(result.items[0].suspended).toBeUndefined();
  });

  it("reads a definition by key with GET", async () => {
    recorded.length = 0;
    const definition = await adapter().getProcessDefinition({ definitionKey: "2251799813686749" });
    expect(recorded.some((entry) => entry.method === "GET" && entry.path === "/v2/process-definitions/2251799813686749")).toBe(true);
    expect(definition?.processId).toBe("order-approval");
  });

  it("reads the BPMN XML from a text/xml answer", async () => {
    const xml = await adapter().getBpmnXml("2251799813686749");
    expect(xml).toContain("bpmn:definitions");
  });
});

describe("instances", () => {
  it("maps state filters and reads the current position in one extra call", async () => {
    recorded.length = 0;
    const result = await adapter().listInstances({ businessId: "ORDER-1001", state: "incident", limit: 20, offset: 0 });
    const search = recorded.find((entry) => entry.path === "/v2/process-instances/search")!;
    expect(search.body).toMatchObject({ filter: { businessId: "ORDER-1001", hasIncident: true } });
    expect(result.items[0]).toMatchObject({ instanceKey: "2251799813685250", businessId: "ORDER-1001", currentActivityId: "review" });
  });

  it("returns the active element instances as the position", async () => {
    const positions = await adapter().getActivityInstances("2251799813685250");
    expect(positions[0]).toMatchObject({ activityId: "review", activityType: "USER_TASK" });
  });

  it("parses variables as JSON values", async () => {
    const variables = await adapter().getVariables("2251799813685250", { includeLarge: false });
    expect(variables[0]).toMatchObject({ name: "amount", value: 250 });
  });

  it("maps incidents with their job key and state", async () => {
    recorded.length = 0;
    const incidents = await adapter().listIncidents({ instanceKey: "2251799813685250", state: "open", since: "2026-12-17T00:00:00.000Z", limit: 20, offset: 0 });
    expect(incidents.items[0]).toMatchObject({ incidentKey: "77", jobKey: "99", type: "JOB_NO_RETRIES", state: "open" });
    const call = recorded.find((entry) => entry.path === "/v2/incidents/search")!;
    // IncidentFilter has no `state` field across supported 8.x versions.
    expect((call.body as { filter: Record<string, unknown> }).filter).not.toHaveProperty("state");
    expect((call.body as { filter: Record<string, unknown> }).filter.creationTime).toEqual({ $gt: "2026-12-17T00:00:00.000Z" });
    // The resolved row the stub returns must not appear in an open query.
    expect(incidents.items.map((item) => item.state)).toEqual(["open"]);
    const resolved = await adapter().listIncidents({ instanceKey: "2251799813685250", state: "resolved", limit: 20, offset: 0 });
    expect(resolved.items.map((item) => item.state)).toEqual(["resolved"]);
  });

  it("maps user tasks", async () => {
    const tasks = await adapter().listUserTasks({ instanceKey: "2251799813685250", limit: 20, offset: 0 });
    expect(tasks.items[0]).toMatchObject({ taskKey: "555", assignee: "demo", candidateGroups: ["sales"] });
  });
});

describe("writes", () => {
  it("starts with native variables and a native businessId on 8.11", async () => {
    recorded.length = 0;
    const result = await adapter("8.11.0").startInstance({ processId: "order-approval", businessId: "ORDER-1001", variables: { amount: 250, customer: "acme" } });
    const call = recorded.find((entry) => entry.path === "/v2/process-instances" && entry.method === "POST")!;
    expect(call.body).toMatchObject({ processDefinitionId: "order-approval", businessId: "ORDER-1001", variables: { amount: 250, customer: "acme" } });
    expect(result.instanceKey).toBe("2251799813685251");
  });

  it("wraps variables and stores the business id in a variable on 8.8", async () => {
    recorded.length = 0;
    const result = await adapter("8.8.5").startInstance({ processId: "order-approval", businessId: "ORDER-1001", variables: { amount: 250 } });
    const call = recorded.find((entry) => entry.path === "/v2/process-instances" && entry.method === "POST")!;
    const body = call.body as { variables: Record<string, { value: string }>; businessId?: string };
    expect(body.businessId).toBeUndefined();
    expect(body.variables.amount).toEqual({ value: "250" });
    expect(body.variables.businessKey).toEqual({ value: '"ORDER-1001"' });
    expect(result.notes.join(" ")).toMatch(/businessKey/);
  });

  it("resolves incidents as a batch operation", async () => {
    const result = await adapter().resolveIncidents({ instanceKey: "2251799813685250", strategy: "retry" });
    expect(result.batchOperationKey).toBe("900");
    expect(result.notes.join(" ")).toMatch(/asynchronous/);
  });

  it("cancels through the cancellation endpoint", async () => {
    recorded.length = 0;
    await adapter().cancelInstance("2251799813685250", "test");
    expect(recorded.some((entry) => entry.path === "/v2/process-instances/2251799813685250/cancellation")).toBe(true);
  });

  it("refuses to fake a deployment list", async () => {
    await expect(adapter().listDeployments({ limit: 20, offset: 0 })).rejects.toMatchObject({ code: "VERSION_UNSUPPORTED" });
  });
});

describe("error mapping", () => {
  it("turns an unknown endpoint into a coded error, not a raw body", async () => {
    await expect(
      adapter().listProcessDefinitions({ processId: "x", latestOnly: true, includeSuspended: true, limit: 1, offset: 0, sort: "version_desc" }),
    ).resolves.toBeDefined();
    const config = loadConfig({ CAMUNDA_BASE_URL: baseUrl, CAMUNDA_VERSION: "8", MCP_AUDIT_LOG: "false" } as NodeJS.ProcessEnv);
    const http = new CamundaHttp(config, `${baseUrl}/v2`);
    await expect(http.request({ method: "GET", path: "/does-not-exist", what: "probing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
