/**
 * HTTP client for the Camunda REST APIs.
 *
 * Responsibilities kept here, and nowhere else: base-URL joining, auth header
 * resolution (including a cached OAuth token), timeouts, response-size limits,
 * JSON parsing, and turning upstream failures into the server's error
 * vocabulary.
 *
 * Two things that were wrong in 0.1.x and are fixed here:
 *  - the timeout used to stop covering the request once the headers arrived,
 *    so a server that dripped the body could hang a tool forever;
 *  - any 200 that was not JSON was rejected, which made the Camunda 8 BPMN XML
 *    endpoint (text/xml) impossible to call.
 */

import type { CamundaConfig } from "./config.js";
import { ConfigError } from "./config.js";
import { errorForStatus, ToolError, sanitizeUpstreamMessage } from "./errors.js";

export interface RequestOptions {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path relative to the API root, e.g. "/process-instance" or "/deployments". */
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
  /** multipart/form-data parts, for deployments. */
  form?: { fields?: Record<string, string>; files?: Array<{ field: string; filename: string; content: string | Uint8Array; contentType: string }> };
  /** What the call is doing, used in error messages ("reading process instances"). */
  what: string;
  /** Allow a 404 to be returned as null instead of throwing. */
  allowNotFound?: boolean;
  /** "text" accepts a non-JSON 200 body and returns it as a string (BPMN XML). */
  accept?: "json" | "text";
}

interface CachedToken {
  value: string;
  expiresAt: number;
}

/** Refuse absurd responses instead of pushing megabytes into the model's context. */
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export class CamundaHttp {
  private token: CachedToken | undefined;

  constructor(
    private readonly config: CamundaConfig,
    private readonly apiRoot: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly maxResponseBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
  ) {}

  /** Full URL for a path, for logs and for error hints. */
  url(path: string, query?: RequestOptions["query"]): string {
    const url = new URL(`${this.apiRoot}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  async request<T = unknown>(options: RequestOptions): Promise<T> {
    const url = this.url(options.path, options.query);
    const headers: Record<string, string> = { Accept: options.accept === "text" ? "text/xml, application/xml, application/json" : "application/json" };
    const authHeader = await this.authHeader();
    if (authHeader) headers.Authorization = authHeader;

    let body: string | FormData | undefined;
    if (options.form) {
      body = this.buildForm(options.form);
    } else if (options.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.json);
    }

    // One abort window covers the request *and* reading the body: a server that
    // sends headers and then stalls must still time out.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: options.method,
        headers,
        body,
        signal: controller.signal,
      });
      const text = await this.readBody(response, options);
      return this.interpret<T>(response, text, options, url);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      if (controller.signal.aborted) {
        throw new ToolError("TIMEOUT", `Camunda did not finish answering within ${this.config.timeoutMs} ms while ${options.what}.`, {
          hint: "Raise MCP_TIMEOUT_MS or check that the engine is responsive.",
        });
      }
      throw new ToolError("UPSTREAM_ERROR", `Could not reach Camunda at ${this.apiRoot} while ${options.what}: ${(error as Error).message}`, {
        hint: "Check CAMUNDA_BASE_URL, network reachability and TLS trust.",
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async readBody(response: Response, options: RequestOptions): Promise<string> {
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > this.maxResponseBytes) {
      throw new ToolError("UPSTREAM_ERROR", `Camunda is returning ${declared} bytes while ${options.what}, above this server's ${this.maxResponseBytes}-byte limit.`, {
        hint: "Narrow the request (a smaller limit, fewer fields) or raise the server's response limit if the size is legitimate.",
      });
    }
    const text = await response.text();
    if (text.length > this.maxResponseBytes) {
      throw new ToolError("UPSTREAM_ERROR", `Camunda returned more than ${this.maxResponseBytes} bytes while ${options.what}.`, {
        hint: "Narrow the request (a smaller limit, fewer fields) rather than pulling this into context.",
      });
    }
    return text;
  }

  private interpret<T>(response: Response, text: string, options: RequestOptions, url: string): T {
    const contentType = response.headers.get("content-type") ?? "";
    const isJson = contentType.includes("application/json");

    let parsed: unknown;
    if (text.length > 0) {
      if (isJson) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      } else {
        parsed = text;
      }
    }

    if (response.status === 404 && options.allowNotFound) return null as T;
    if (!response.ok) {
      if (!isJson && typeof parsed === "string" && parsed.trimStart().startsWith("<")) {
        throw new ToolError("UPSTREAM_ERROR", `Camunda answered with an HTML page while ${options.what} (HTTP ${response.status}).`, {
          hint: "The URL points at a web front-end, not the REST API. For Camunda 7 use the server root and let the server append /engine-rest.",
          httpStatus: response.status,
        });
      }
      throw errorForStatus(response.status, parsed, options.what);
    }
    if (response.status === 204) return undefined as T;
    if (parsed === undefined) {
      throw new ToolError("UPSTREAM_ERROR", `Camunda returned an empty body while ${options.what}.`, {
        hint: `The request reached ${url} but the engine sent nothing back.`,
      });
    }
    if (options.accept === "text") return parsed as T;
    if (typeof parsed === "string" && parsed.trim().length > 0 && !isJson) {
      throw new ToolError("UPSTREAM_ERROR", `Camunda returned non-JSON content while ${options.what}: ${sanitizeUpstreamMessage(parsed)}`, {
        hint: "The base URL may be pointing at the wrong path on this server.",
      });
    }
    return parsed as T;
  }

  private buildForm(form: NonNullable<RequestOptions["form"]>): FormData {
    const data = new FormData();
    for (const [name, value] of Object.entries(form.fields ?? {})) {
      data.append(name, value);
    }
    for (const file of form.files ?? []) {
      const bytes = typeof file.content === "string" ? new TextEncoder().encode(file.content) : file.content;
      data.append(file.field, new Blob([bytes], { type: file.contentType }), file.filename);
    }
    return data;
  }

  private async authHeader(): Promise<string | undefined> {
    const auth = this.config.auth;
    switch (auth.mode) {
      case "none":
        return undefined;
      case "basic":
        return `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;
      case "bearer":
        return `Bearer ${auth.token}`;
      case "oauth": {
        const token = await this.oauthToken();
        return `Bearer ${token}`;
      }
    }
  }

  private async oauthToken(): Promise<string> {
    const oauth = this.config.auth.oauth;
    if (!oauth) {
      throw new ConfigError("OAuth mode is selected but no OAuth settings were parsed.", "Set CAMUNDA_TOKEN_URL and CAMUNDA_CLIENT_ID.");
    }
    const now = Date.now();
    if (this.token && this.token.expiresAt > now + 30_000) {
      return this.token.value;
    }

    const params = new URLSearchParams();
    if (oauth.clientSecret !== undefined) {
      params.set("grant_type", "client_credentials");
      params.set("client_id", oauth.clientId);
      params.set("client_secret", oauth.clientSecret);
    } else {
      params.set("grant_type", "password");
      params.set("client_id", oauth.clientId);
      params.set("username", oauth.username ?? "");
      params.set("password", oauth.password ?? "");
    }
    if (oauth.scope) params.set("scope", oauth.scope);
    if (oauth.audience) params.set("audience", oauth.audience);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    let response: Response;
    let body: string;
    try {
      response = await this.fetchImpl(oauth.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: params.toString(),
        signal: controller.signal,
      });
      body = await response.text();
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ToolError("TIMEOUT", `The OAuth token endpoint did not answer within ${this.config.timeoutMs} ms.`, { hint: "Check CAMUNDA_TOKEN_URL and network reachability." });
      }
      throw new ToolError("AUTH_FAILED", `Could not reach the OAuth token endpoint ${oauth.tokenUrl}: ${(error as Error).message}`, {
        hint: "Check CAMUNDA_TOKEN_URL and network reachability.",
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new ToolError("AUTH_FAILED", `The OAuth token endpoint refused the request (HTTP ${response.status}): ${sanitizeUpstreamMessage(body)}`, {
        hint: "Check the client id, secret and grant type. A 401 here is a credential problem, not a Camunda problem.",
        httpStatus: response.status,
      });
    }
    let payload: { access_token?: string; expires_in?: number };
    try {
      payload = JSON.parse(body) as { access_token?: string; expires_in?: number };
    } catch {
      throw new ToolError("AUTH_FAILED", "The OAuth token endpoint answered with something that is not JSON.", {
        hint: "CAMUNDA_TOKEN_URL may point at a login page rather than the token endpoint.",
      });
    }
    if (!payload.access_token) {
      throw new ToolError("AUTH_FAILED", "The OAuth token endpoint returned no access_token.", {
        hint: "Check the grant type and the client configuration.",
      });
    }
    const ttl = (payload.expires_in ?? 60) * 1000;
    this.token = { value: payload.access_token, expiresAt: now + ttl };
    return payload.access_token;
  }
}
