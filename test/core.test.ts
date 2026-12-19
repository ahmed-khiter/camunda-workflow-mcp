import { describe, expect, it } from "vitest";
import { ConfigError, clampLimit, loadConfig } from "../src/core/config.js";
import { canonicalize, evaluateGuard, hashChange, assertWritable } from "../src/core/guard.js";
import { ToolError, errorForStatus, sanitizeUpstreamMessage } from "../src/core/errors.js";

const baseEnv = { CAMUNDA_BASE_URL: "http://localhost:8080" } as NodeJS.ProcessEnv;

describe("config", () => {
  it("refuses to start without a base URL", () => {
    expect(() => loadConfig({} as NodeJS.ProcessEnv)).toThrow(ConfigError);
  });

  it("rejects a base URL that is not a URL", () => {
    expect(() => loadConfig({ CAMUNDA_BASE_URL: "localhost:8080" } as NodeJS.ProcessEnv)).toThrow(/not a usable URL/);
  });

  it("defaults to read-only, auto version detection and 20 results", () => {
    const config = loadConfig(baseEnv);
    expect(config.mode).toBe("read-only");
    expect(config.version).toBe("auto");
    expect(config.maxResults).toBe(20);
    expect(config.auth.mode).toBe("none");
    expect(config.historyTimeToLive).toBe(180);
  });

  it("infers basic auth from a username and password", () => {
    const config = loadConfig({ ...baseEnv, CAMUNDA_USERNAME: "demo", CAMUNDA_PASSWORD: "demo" } as NodeJS.ProcessEnv);
    expect(config.auth.mode).toBe("basic");
  });

  it("infers oauth when a token URL and client id are present", () => {
    const config = loadConfig({
      ...baseEnv,
      CAMUNDA_TOKEN_URL: "https://id.example.com/token",
      CAMUNDA_CLIENT_ID: "mcp",
      CAMUNDA_CLIENT_SECRET: "s3cret",
    } as NodeJS.ProcessEnv);
    expect(config.auth.mode).toBe("oauth");
    expect(config.auth.oauth?.clientSecret).toBe("s3cret");
  });

  it("fails loudly on a half-configured basic auth", () => {
    expect(() => loadConfig({ ...baseEnv, CAMUNDA_AUTH: "basic", CAMUNDA_USERNAME: "demo" } as NodeJS.ProcessEnv)).toThrow(/CAMUNDA_PASSWORD/);
  });

  it("clamps a requested limit to the hard cap", () => {
    const config = loadConfig({ ...baseEnv, MCP_MAX_RESULTS: "20", MCP_HARD_MAX_RESULTS: "50" } as NodeJS.ProcessEnv);
    expect(clampLimit(config, 500)).toBe(50);
    expect(clampLimit(config, undefined)).toBe(20);
    expect(clampLimit(config, 0)).toBe(20);
  });
});

describe("write guard", () => {
  it("is stable across key order", () => {
    expect(canonicalize({ a: 1, b: { c: 2, d: 3 } })).toBe(canonicalize({ b: { d: 3, c: 2 }, a: 1 }));
  });

  it("defaults to preview and never applies", () => {
    const decision = evaluateGuard({}, { x: 1 });
    expect(decision.mode).toBe("preview");
    expect(decision.shouldApply).toBe(false);
    expect(decision.previewHash).toHaveLength(32);
  });

  it("refuses execute without a hash", () => {
    expect(() => evaluateGuard({ apply: "execute" }, { x: 1 })).toThrow(ToolError);
    try {
      evaluateGuard({ apply: "execute" }, { x: 1 });
    } catch (error) {
      expect((error as ToolError).code).toBe("GUARD_MISMATCH");
    }
  });

  it("refuses a stale hash", () => {
    const hash = hashChange({ x: 1 });
    expect(() => evaluateGuard({ apply: "execute", expectedHash: hash }, { x: 2 })).toThrow(/not the change you previewed/);
  });

  it("applies when the hash matches the payload", () => {
    const payload = { instanceKey: "1", variables: { amount: 250 } };
    const decision = evaluateGuard({ apply: "execute", expectedHash: hashChange(payload) }, payload);
    expect(decision.shouldApply).toBe(true);
  });

  it("blocks writes in read-only mode", () => {
    expect(() => assertWritable("read-only")).toThrow(/read-only/);
    expect(() => assertWritable("read-write")).not.toThrow();
  });
});

describe("errors", () => {
  it("maps auth failures", () => {
    const error = errorForStatus(401, { message: "bad creds" }, "reading instances");
    expect(error.code).toBe("AUTH_FAILED");
    expect(error.options.httpStatus).toBe(401);
  });

  it("maps a missing resource", () => {
    expect(errorForStatus(404, { message: "nope" }, "reading").code).toBe("NOT_FOUND");
  });

  it("maps a rejected payload", () => {
    expect(errorForStatus(400, { message: "ENGINE-12018" }, "deploying").code).toBe("VALIDATION_FAILED");
  });

  it("strips markup from upstream messages", () => {
    expect(sanitizeUpstreamMessage("<html><body><h1>Error</h1></body></html>")).toBe("Error");
  });

  it("never leaks a stack trace shape", () => {
    const message = sanitizeUpstreamMessage("at java.lang.Thread.run(Thread.java:1583)");
    expect(message).not.toContain("<");
  });
});

describe("result size and paging", () => {
  it("actually slices to the requested limit", async () => {
    const { page } = await import("../src/core/result.js");
    const result = page([1, 2, 3, 4, 5], 2, 0);
    expect(result.items).toEqual([1, 2]);
    expect(result.page.truncated).toBe(true);
    expect(result.page.nextOffset).toBe(2);
  });

  it("trims a document that would flood the caller, and says so", async () => {
    const { ok } = await import("../src/core/result.js");
    const huge = Array.from({ length: 5000 }, (_, index) => ({ index, blob: "x".repeat(200) }));
    const result = ok({ items: huge });
    const document = result.structuredContent as { items: unknown[]; truncated?: boolean; notes?: string[] };
    expect(document.items.length).toBeLessThan(5000);
    expect(document.truncated).toBe(true);
    expect((document.notes ?? []).join(" ")).toContain("trimmed");
    expect(Buffer.byteLength(result.content[0].text as string)).toBeLessThan(450_000);
  });
});

describe("BPMN element extraction", () => {
  it("reads elements with any namespace prefix, not just bpmn:", async () => {
    const { extractElements } = await import("../src/tools/read.js");
    const xml = '<bpmn2:definitions xmlns:bpmn2="x"><bpmn2:process id="p"><bpmn2:userTask id="review" name="Review"/></bpmn2:process></bpmn2:definitions>';
    expect(extractElements(xml)).toEqual([{ elementId: "review", name: "Review", type: "userTask" }]);
  });
});

describe("script tasks", () => {
  it("carries the script into the XML on Camunda 7", async () => {
    const { buildBpmn } = await import("../src/bpmn/build.js");
    const result = buildBpmn(
      {
        processId: "p",
        name: "P",
        elements: [
          { id: "start", type: "startEvent" },
          { id: "run", type: "scriptTask", script: "execution.setVariable('x', 1)", scriptFormat: "javascript" },
          { id: "end", type: "endEvent" },
        ],
        flows: [
          { from: "start", to: "run" },
          { from: "run", to: "end" },
        ],
      },
      { version: "7", historyTimeToLive: 180 },
    );
    expect(result.valid).toBe(true);
    expect(result.bpmnXml).toContain('scriptFormat="javascript"');
    expect(result.bpmnXml).toContain("execution.setVariable");
  });

  it("refuses a script task with no script", async () => {
    const { buildBpmn } = await import("../src/bpmn/build.js");
    const result = buildBpmn(
      {
        processId: "p",
        name: "P",
        elements: [
          { id: "start", type: "startEvent" },
          { id: "run", type: "scriptTask" },
          { id: "end", type: "endEvent" },
        ],
        flows: [
          { from: "start", to: "run" },
          { from: "run", to: "end" },
        ],
      },
      { version: "7", historyTimeToLive: 180 },
    );
    expect(result.valid).toBe(false);
    expect(result.issues.some((issue) => issue.code === "SCRIPT_TASK_WITHOUT_SCRIPT")).toBe(true);
  });
});
