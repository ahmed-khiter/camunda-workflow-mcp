/**
 * One error shape for every tool in this server.
 *
 * A model reading an error needs three things: what failed, what it can do
 * about it, and enough structure to branch on. Raw upstream bodies, HTML and
 * stack traces are never passed through.
 */

export type ErrorCode =
  | "CONFIG_MISSING"
  | "BAD_INPUT"
  | "AUTH_FAILED"
  | "NOT_FOUND"
  | "AMBIGUOUS_MATCH"
  | "VALIDATION_FAILED"
  | "VERSION_UNSUPPORTED"
  | "GUARD_MISMATCH"
  | "WRITE_DISABLED"
  | "UPSTREAM_ERROR"
  | "TIMEOUT";

export interface ToolErrorPayload {
  code: ErrorCode;
  message: string;
  hint?: string;
  httpStatus?: number;
  details?: unknown;
}

export class ToolError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly options: { hint?: string; httpStatus?: number; details?: unknown } = {},
  ) {
    super(message);
    this.name = "ToolError";
  }

  toPayload(): ToolErrorPayload {
    return {
      code: this.code,
      message: this.message,
      ...(this.options.hint ? { hint: this.options.hint } : {}),
      ...(this.options.httpStatus !== undefined ? { httpStatus: this.options.httpStatus } : {}),
      ...(this.options.details !== undefined ? { details: this.options.details } : {}),
    };
  }
}

/** Strip anything that looks like markup so an HTML error page never reaches the model. */
export function sanitizeUpstreamMessage(raw: string, maxLength = 500): string {
  const withoutTags = raw.replace(/<[^>]*>/g, " ");
  const collapsed = withoutTags.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return "The engine returned an empty error body.";
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength)}…` : collapsed;
}

/**
 * Map an HTTP status to the server's error vocabulary. `body` is the parsed
 * JSON when the response had one, so engine-specific messages survive.
 */
export function errorForStatus(status: number, body: unknown, what: string): ToolError {
  const detail =
    typeof body === "object" && body !== null
      ? ((body as Record<string, unknown>).message ?? (body as Record<string, unknown>).error ?? undefined)
      : undefined;
  const message = typeof detail === "string" ? sanitizeUpstreamMessage(detail) : sanitizeUpstreamMessage(String(body ?? ""));

  if (status === 401 || status === 403) {
    return new ToolError("AUTH_FAILED", `Camunda refused the credentials while ${what} (HTTP ${status}): ${message}`, {
      hint: "Check CAMUNDA_AUTH and its credentials. A 401 means the engine understood the request and rejected the identity; a 403 means the identity lacks the permission.",
      httpStatus: status,
    });
  }
  if (status === 404) {
    return new ToolError("NOT_FOUND", `Camunda has no such resource while ${what}: ${message}`, {
      hint: "Confirm the id with the matching list tool (camunda_list_process_definitions, camunda_list_instances) instead of reusing an id from memory.",
      httpStatus: status,
    });
  }
  if (status === 400 || status === 422) {
    return new ToolError("VALIDATION_FAILED", `Camunda rejected the request while ${what} (HTTP ${status}): ${message}`, {
      hint: "The engine refused the payload. Read the message above; if it names a BPMN element or a field, fix that and retry.",
      httpStatus: status,
    });
  }
  if (status === 429) {
    return new ToolError("UPSTREAM_ERROR", `Camunda rate-limited the request while ${what} (HTTP 429): ${message}`, {
      hint: "Wait before retrying; do not loop.",
      httpStatus: status,
    });
  }
  return new ToolError("UPSTREAM_ERROR", `Camunda returned HTTP ${status} while ${what}: ${message}`, {
    hint: "This is an upstream failure, not a problem with the arguments. Check that CAMUNDA_BASE_URL points at the engine and that the engine is healthy.",
    httpStatus: status,
  });
}

export function isToolError(value: unknown): value is ToolError {
  return value instanceof ToolError;
}
