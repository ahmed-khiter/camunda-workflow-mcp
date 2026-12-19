/**
 * The write guard: preview -> hash -> execute.
 *
 * Every write tool computes what it is about to do, hashes it, and only acts
 * when the caller echoes that hash back. A preview that has gone stale (the
 * target changed underneath) can therefore never be applied by accident, and
 * a model that skipped the preview is forced through it.
 */

import { createHash } from "node:crypto";
import { ToolError } from "./errors.js";

export type ApplyMode = "preview" | "execute";

export interface GuardInput {
  apply?: ApplyMode;
  expectedHash?: string;
}

/**
 * Stable JSON: object keys sorted, arrays kept in order. Two structurally
 * equal payloads always produce the same string, whatever order the caller
 * happened to build them in.
 */
export function canonicalize(value: unknown): string {
  const seen = new WeakSet<object>();
  const walk = (node: unknown): unknown => {
    if (node === null || typeof node !== "object") return node;
    if (seen.has(node as object)) return "[circular]";
    seen.add(node as object);
    if (Array.isArray(node)) return node.map(walk);
    const entries = Object.entries(node as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const out: Record<string, unknown> = {};
    for (const [key, value] of entries) out[key] = walk(value);
    return out;
  };
  return JSON.stringify(walk(value));
}

/** Short, stable hash used as the preview token. */
export function hashChange(payload: unknown): string {
  return createHash("sha256").update(canonicalize(payload)).digest("hex").slice(0, 32);
}

export interface GuardDecision {
  mode: ApplyMode;
  previewHash: string;
  /** True only when the caller asked to execute and the hash matched. */
  shouldApply: boolean;
}

/**
 * Decide whether a write may proceed.
 *
 * Default is preview. `apply: "execute"` without a hash, or with the wrong
 * one, is refused — never silently downgraded to a preview, because a model
 * that believes it wrote something it did not is worse than an error.
 */
export function evaluateGuard(input: GuardInput, payload: unknown): GuardDecision {
  const previewHash = hashChange(payload);
  const mode: ApplyMode = input.apply ?? "preview";

  if (mode === "preview") {
    return { mode, previewHash, shouldApply: false };
  }
  if (mode !== "execute") {
    throw new ToolError("BAD_INPUT", `apply must be "preview" or "execute", got "${String(mode)}".`, {
      hint: "Call the tool once with apply omitted (preview), then again with apply: \"execute\" and the returned previewHash.",
    });
  }
  if (!input.expectedHash) {
    throw new ToolError("GUARD_MISMATCH", "apply is \"execute\" but no expectedHash was supplied.", {
      hint: `Run the same call with apply: "preview" first; it returns previewHash ${previewHash}. Pass that value as expectedHash to execute.`,
    });
  }
  if (input.expectedHash !== previewHash) {
    throw new ToolError("GUARD_MISMATCH", "The change you are executing is not the change you previewed.", {
      hint: "The arguments differ from the previewed call. Run the preview again with the exact arguments you intend to apply, and use the new previewHash.",
      details: { expectedHash: input.expectedHash, actualHash: previewHash },
    });
  }
  return { mode, previewHash, shouldApply: true };
}

/** Throw if the server is in read-only mode. Write tools are not registered in that mode, so this is a second line of defence. */
export function assertWritable(mode: string): void {
  if (mode !== "read-write") {
    throw new ToolError("WRITE_DISABLED", "This server is running in read-only mode.", {
      hint: "Set MCP_MODE=read-write in the MCP client configuration to register the write tools.",
    });
  }
}
