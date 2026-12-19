/**
 * Audit log: one JSON line per write attempt, previews included.
 *
 * The point is that a human can answer "what did the agent do to this engine,
 * and when" without reading a transcript. Secrets are redacted by key name.
 */

import { appendFileSync } from "node:fs";
import type { CamundaConfig } from "./config.js";

export type AuditOutcome = "preview" | "applied" | "refused" | "error";

export interface AuditEntry {
  tool: string;
  outcome: AuditOutcome;
  target?: Record<string, unknown>;
  previewHash?: string;
  error?: { code: string; message: string };
  durationMs?: number;
}

const SECRET_KEY = /pass|secret|token|authorization|credential/i;

/** Replace values whose key looks secret, at any depth. */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SECRET_KEY.test(key) ? "[redacted]" : redact(inner);
  }
  return out;
}

export function createAudit(config: CamundaConfig) {
  return function audit(entry: AuditEntry): void {
    if (!config.auditLog) return;
    // Redact the whole entry: an error message or a nested detail can carry a
    // credential just as easily as `target` can.
    const line = JSON.stringify(redact({ ts: new Date().toISOString(), server: "camunda-workflow-mcp", ...entry }));
    // stderr is the MCP-safe channel: stdout carries protocol traffic.
    process.stderr.write(`${line}\n`);
    if (config.auditLogFile) {
      try {
        appendFileSync(config.auditLogFile, `${line}\n`, { encoding: "utf8" });
      } catch (error) {
        process.stderr.write(
          `${JSON.stringify({ ts: new Date().toISOString(), server: "camunda-workflow-mcp", tool: "audit", outcome: "error", error: { code: "AUDIT_LOG_FAILED", message: (error as Error).message } })}\n`,
        );
      }
    }
  };
}

export type Audit = ReturnType<typeof createAudit>;
