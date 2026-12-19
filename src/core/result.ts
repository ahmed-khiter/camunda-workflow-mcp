/**
 * Tool result helpers.
 *
 * Every tool returns the same envelope: a JSON document as text (so any MCP
 * client can read it), the same document as structuredContent (so a client
 * that supports it can read fields), and errors in one shape.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ToolError, isToolError } from "./errors.js";

export interface PageInfo {
  total?: number;
  truncated?: boolean;
  nextOffset?: number;
}

/** Hard ceiling for one tool result, so a wide instance cannot flood the caller. */
const MAX_RESULT_BYTES = 400_000;

/**
 * Trim a page of results and describe the trim instead of silently cutting.
 * The slice is real: a caller that asks for 5 gets 5 even if the engine
 * returned more.
 */
export function page<T>(items: T[], requestedLimit: number, offset: number, total?: number): { items: T[]; page: PageInfo } {
  const limit = Math.max(0, requestedLimit);
  const sliced = items.length > limit ? items.slice(0, limit) : items;
  const truncated = total !== undefined ? offset + sliced.length < total : items.length > sliced.length || items.length === limit;
  return {
    items: sliced,
    page: {
      ...(total !== undefined ? { total } : {}),
      ...(truncated ? { truncated: true, nextOffset: offset + sliced.length } : {}),
    },
  };
}

/**
 * Shrink a document until it fits, and say what was cut. Silently returning a
 * 40 MB variable tree is worse than returning the first rows with a note.
 */
function fitToCap(document: Record<string, unknown>, capBytes: number): Record<string, unknown> {
  const cuts: string[] = [];
  let size = Buffer.byteLength(JSON.stringify(document));
  if (size <= capBytes) return document;

  for (let pass = 0; pass < 12 && size > capBytes; pass += 1) {
    let target: { array: unknown[]; label: string } | undefined;
    const consider = (value: unknown, label: string): void => {
      if (Array.isArray(value) && (target === undefined || value.length > target.array.length)) target = { array: value, label };
    };
    for (const [key, value] of Object.entries(document)) {
      consider(value, key);
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        for (const [innerKey, inner] of Object.entries(value as Record<string, unknown>)) consider(inner, `${key}.${innerKey}`);
      }
    }
    if (target === undefined) break;
    const chosen = target;
    const keep = Math.max(1, Math.floor(chosen.array.length / 2));
    chosen.array.length = keep;
    cuts.push(`${chosen.label} cut to ${keep}`);
    size = Buffer.byteLength(JSON.stringify(document));
  }

  if (cuts.length > 0) {
    const existing = Array.isArray(document.notes) ? (document.notes as unknown[]) : [];
    document.notes = [...existing, `Result trimmed to stay under ${capBytes} bytes: ${cuts.join("; ")}. Narrow the query for the rest.`];
    document.truncated = true;
  }
  return document;
}

export function ok(payload: Record<string, unknown>): CallToolResult {
  const document = fitToCap({ ok: true, ...payload }, MAX_RESULT_BYTES);
  return {
    content: [{ type: "text", text: JSON.stringify(document, null, 2) }],
    structuredContent: document,
  };
}

export function fail(error: unknown): CallToolResult {
  const toolError = isToolError(error) ? error : undefined;
  const payload = toolError
    ? toolError.toPayload()
    : { code: "UPSTREAM_ERROR" as const, message: (error as Error)?.message ?? String(error) };
  const document = { ok: false, error: payload };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(document, null, 2) }],
    structuredContent: document,
  };
}

/**
 * Wrap a tool handler so every thrown error becomes the standard error result
 * and nothing escapes as an unhandled rejection.
 */
export function handler<A>(fn: (args: A) => Promise<CallToolResult>): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (error) {
      return fail(error);
    }
  };
}
