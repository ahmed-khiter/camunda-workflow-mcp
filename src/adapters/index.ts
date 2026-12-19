/**
 * Adapter selection.
 *
 * The version comes from configuration (CAMUNDA_VERSION=7|8) or is detected
 * once and cached. No tool ever asks which version it is talking to: they all
 * call the same methods, and the adapter does the mapping.
 */

import { CamundaHttp } from "../core/http.js";
import type { CamundaConfig } from "../core/config.js";
import { ToolError } from "../core/errors.js";
import { Camunda7Adapter } from "./v7.js";
import { Camunda8Adapter } from "./v8.js";

export type CamundaAdapter = Camunda7Adapter | Camunda8Adapter;

function withPath(baseUrl: string, suffix: string): string {
  if (baseUrl.endsWith(suffix)) return baseUrl;
  return `${baseUrl}${suffix}`;
}

/** v7 lives under /engine-rest, v8 under /v2 — unless the caller already included it. */
export function apiRootFor(config: CamundaConfig, version: "7" | "8"): string {
  if (version === "7") {
    return config.baseUrl.endsWith("/engine-rest") ? config.baseUrl : withPath(config.baseUrl, "/engine-rest");
  }
  return config.baseUrl.endsWith("/v2") ? config.baseUrl : withPath(config.baseUrl, "/v2");
}

async function detectVersion(config: CamundaConfig, fetchImpl: typeof fetch): Promise<"7" | "8"> {
  // v8 answers /v2/topology; v7 answers /engine-rest/version. Try both, and
  // report what was actually reachable instead of guessing.
  const candidates: Array<{ version: "7" | "8"; path: string }> = [
    { version: "8", path: "/topology" },
    { version: "7", path: "/version" },
  ];
  const failures: string[] = [];
  for (const candidate of candidates) {
    const http = new CamundaHttp(config, apiRootFor(config, candidate.version), fetchImpl);
    try {
      await http.request({
        method: "GET",
        path: candidate.path,
        what: `detecting whether this is Camunda ${candidate.version}`,
      });
      return candidate.version;
    } catch (error) {
      failures.push(`Camunda ${candidate.version} probe ${candidate.path}: ${(error as Error).message}`);
    }
  }
  throw new ToolError("UPSTREAM_ERROR", `Could not tell whether ${config.baseUrl} is Camunda 7 or 8.`, {
    hint: "Set CAMUNDA_VERSION=7 or CAMUNDA_VERSION=8 explicitly. Camunda 7 answers /engine-rest/version; Camunda 8 answers /v2/topology.",
    details: { probes: failures },
  });
}

let cached: { adapter: CamundaAdapter; key: string } | undefined;

export async function getAdapter(config: CamundaConfig, fetchImpl: typeof fetch = fetch): Promise<CamundaAdapter> {
  const key = `${config.baseUrl}|${config.version}`;
  if (cached && cached.key === key) return cached.adapter;

  const version = config.version === "auto" ? await detectVersion(config, fetchImpl) : config.version;
  const http = new CamundaHttp(config, apiRootFor(config, version), fetchImpl);
  const adapter: CamundaAdapter = version === "7" ? new Camunda7Adapter(http) : new Camunda8Adapter(http, config.businessIdVariable);
  cached = { adapter, key };
  return adapter;
}

/** Test hook: forget the cached adapter. */
export function resetAdapterCache(): void {
  cached = undefined;
}
