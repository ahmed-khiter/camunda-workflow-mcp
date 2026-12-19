/**
 * Configuration for camunda-workflow-mcp.
 *
 * Everything the server needs comes from environment variables so the same
 * build runs against Camunda 7 and Camunda 8 with no code change: the version
 * is a configuration value (`CAMUNDA_VERSION`), never a branch in a tool.
 */

export type VersionSetting = "auto" | "7" | "8";
export type AuthMode = "none" | "basic" | "bearer" | "oauth";
export type ServerMode = "read-only" | "read-write";

export interface OAuthConfig {
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  username?: string;
  password?: string;
  scope?: string;
  audience?: string;
}

export interface AuthConfig {
  mode: AuthMode;
  username?: string;
  password?: string;
  token?: string;
  oauth?: OAuthConfig;
}

export interface CamundaConfig {
  /** Base URL of the server, e.g. http://localhost:8080. Paths are derived from it. */
  baseUrl: string;
  version: VersionSetting;
  auth: AuthConfig;
  /** Variable name used to emulate a business id on Camunda 8 below 8.10. */
  businessIdVariable: string;
  tenantAllowlist: string[];
  mode: ServerMode;
  auditLog: boolean;
  auditLogFile?: string;
  timeoutMs: number;
  /** Default page size for list tools. */
  maxResults: number;
  /** Hard cap for any limit a caller passes. */
  hardMaxResults: number;
  /** camunda:historyTimeToLive emitted by the BPMN generator for Camunda 7. */
  historyTimeToLive: number;
}

export class ConfigError extends Error {
  readonly code = "CONFIG_MISSING";
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

function readString(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = readString(env, name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${name} must be a positive integer, got "${raw}".`, `Fix ${name} in your MCP client config.`);
  }
  return parsed;
}

function readBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = readString(env, name)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  throw new ConfigError(`${name} must be true or false, got "${raw}".`, `Fix ${name} in your MCP client config.`);
}

function readList(env: NodeJS.ProcessEnv, name: string): string[] {
  const raw = readString(env, name);
  if (raw === undefined) return [];
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function readAuth(env: NodeJS.ProcessEnv): AuthConfig {
  const explicit = readString(env, "CAMUNDA_AUTH")?.toLowerCase();
  const token = readString(env, "CAMUNDA_TOKEN");
  const tokenUrl = readString(env, "CAMUNDA_TOKEN_URL");
  const clientId = readString(env, "CAMUNDA_CLIENT_ID");
  const username = readString(env, "CAMUNDA_USERNAME");
  const password = readString(env, "CAMUNDA_PASSWORD");

  let mode: AuthMode;
  if (explicit !== undefined) {
    if (!["none", "basic", "bearer", "oauth"].includes(explicit)) {
      throw new ConfigError(
        `CAMUNDA_AUTH must be one of none, basic, bearer, oauth (got "${explicit}").`,
        "Set CAMUNDA_AUTH or remove it and let the server infer the mode.",
      );
    }
    mode = explicit as AuthMode;
  } else if (tokenUrl !== undefined && clientId !== undefined) {
    mode = "oauth";
  } else if (token !== undefined) {
    mode = "bearer";
  } else if (username !== undefined && password !== undefined) {
    mode = "basic";
  } else {
    mode = "none";
  }

  switch (mode) {
    case "none":
      return { mode };
    case "basic":
      if (username === undefined || password === undefined) {
        throw new ConfigError(
          "Basic auth needs both CAMUNDA_USERNAME and CAMUNDA_PASSWORD.",
          "Set both, or set CAMUNDA_AUTH=none if the engine is open.",
        );
      }
      return { mode, username, password };
    case "bearer":
      if (token === undefined) {
        throw new ConfigError("Bearer auth needs CAMUNDA_TOKEN.", "Set CAMUNDA_TOKEN to a ready-made access token.");
      }
      return { mode, token };
    case "oauth": {
      if (tokenUrl === undefined || clientId === undefined) {
        throw new ConfigError(
          "OAuth needs CAMUNDA_TOKEN_URL and CAMUNDA_CLIENT_ID.",
          "Set the token endpoint and client id, plus CAMUNDA_CLIENT_SECRET for a confidential client.",
        );
      }
      const clientSecret = readString(env, "CAMUNDA_CLIENT_SECRET");
      if (clientSecret === undefined && (username === undefined || password === undefined)) {
        throw new ConfigError(
          "OAuth needs either CAMUNDA_CLIENT_SECRET (client credentials) or CAMUNDA_USERNAME + CAMUNDA_PASSWORD (password grant).",
          "Set the credentials for the grant type you use.",
        );
      }
      return {
        mode,
        oauth: {
          tokenUrl,
          clientId,
          clientSecret,
          username,
          password,
          scope: readString(env, "CAMUNDA_SCOPE"),
          audience: readString(env, "CAMUNDA_AUDIENCE"),
        },
      };
    }
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CamundaConfig {
  const rawBase = readString(env, "CAMUNDA_BASE_URL");
  if (rawBase === undefined) {
    throw new ConfigError(
      "CAMUNDA_BASE_URL is not set.",
      "Point it at the engine root, e.g. http://localhost:8080. The server appends /engine-rest (v7) or /v2 (v8) itself.",
    );
  }
  let baseUrl: string;
  try {
    const parsed = new URL(rawBase);
    // `new URL("localhost:8080")` parses with protocol "localhost:", which would
    // produce a broken API root. Only http(s) is a real engine address.
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("unsupported protocol");
    }
    baseUrl = parsed.toString().replace(/\/+$/, "");
  } catch {
    throw new ConfigError(
      `CAMUNDA_BASE_URL is not a usable URL: "${rawBase}".`,
      "Use a full URL including the scheme, e.g. http://localhost:8080 (not localhost:8080).",
    );
  }

  const versionRaw = (readString(env, "CAMUNDA_VERSION") ?? "auto").toLowerCase();
  if (!["auto", "7", "8"].includes(versionRaw)) {
    throw new ConfigError(
      `CAMUNDA_VERSION must be auto, 7 or 8 (got "${versionRaw}").`,
      "Leave it unset to detect the version from the engine.",
    );
  }

  const modeRaw = (readString(env, "MCP_MODE") ?? "read-only").toLowerCase();
  if (!["read-only", "read-write"].includes(modeRaw)) {
    throw new ConfigError(`MCP_MODE must be read-only or read-write (got "${modeRaw}").`, "Default is read-only.");
  }

  const maxResults = readInt(env, "MCP_MAX_RESULTS", 20);
  const hardMax = readInt(env, "MCP_HARD_MAX_RESULTS", 100);
  if (maxResults > hardMax) {
    throw new ConfigError(
      `MCP_MAX_RESULTS (${maxResults}) is larger than MCP_HARD_MAX_RESULTS (${hardMax}).`,
      "Lower MCP_MAX_RESULTS or raise the hard cap.",
    );
  }

  return {
    baseUrl,
    version: versionRaw as VersionSetting,
    auth: readAuth(env),
    businessIdVariable: readString(env, "CAMUNDA_BUSINESS_ID_VARIABLE") ?? "businessKey",
    tenantAllowlist: readList(env, "CAMUNDA_TENANT_ALLOWLIST"),
    mode: modeRaw as ServerMode,
    auditLog: readBool(env, "MCP_AUDIT_LOG", true),
    auditLogFile: readString(env, "MCP_AUDIT_LOG_FILE"),
    timeoutMs: readInt(env, "MCP_TIMEOUT_MS", 30_000),
    maxResults,
    hardMaxResults: hardMax,
    historyTimeToLive: readInt(env, "CAMUNDA_HISTORY_TTL_DAYS", 180),
  };
}

/** Resolve a caller-supplied limit against the configured caps. */
export function clampLimit(config: CamundaConfig, requested: number | undefined): number {
  if (requested === undefined) return config.maxResults;
  if (!Number.isInteger(requested) || requested < 1) return config.maxResults;
  return Math.min(requested, config.hardMaxResults);
}
