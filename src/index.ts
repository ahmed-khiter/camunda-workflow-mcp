#!/usr/bin/env node
/**
 * camunda-workflow-mcp entry point.
 *
 * The server never exits because of a bad configuration: if the environment is
 * incomplete it still starts, and every tool answers with the exact missing
 * setting. A crashed process looks like a broken MCP server to the client; an
 * actionable error inside the tool looks like a configuration problem, which
 * is what it is.
 */

import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig, type CamundaConfig } from "./core/config.js";
import { registerReadTools } from "./tools/read.js";
import { registerWriteTools } from "./tools/write.js";
import { ok } from "./core/result.js";

const SERVER_NAME = "camunda-workflow-mcp";
// The version a client reports must be the version that is running; a
// hardcoded string drifts from package.json on the first release.
const SERVER_VERSION = ((): string => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

const instructions = [
  "Tools for a Camunda 7 or Camunda 8 engine. Start with camunda_server_info to learn which version you are on.",
  "To diagnose work: camunda_list_instances or camunda_diagnose_instance. A business id is any string the process was started with; it is matched exactly and its format is never assumed.",
  "To create work: camunda_build_bpmn (validate only) then camunda_deploy_process, or camunda_start_instance.",
  "Every write defaults to preview and returns a previewHash; repeat the call with apply:\"execute\" and that expectedHash to apply it.",
].join(" ");

async function main(): Promise<void> {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions });

  let config: CamundaConfig | undefined;
  let configError: ConfigError | undefined;
  try {
    config = loadConfig();
  } catch (error) {
    configError = error instanceof ConfigError ? error : new ConfigError(String(error), "Check the MCP client configuration.");
  }

  if (config) {
    registerReadTools(server, config);
    registerWriteTools(server, config);
    process.stderr.write(
      `${JSON.stringify({
        ts: new Date().toISOString(),
        server: SERVER_NAME,
        event: "started",
        mode: config.mode,
        version: config.version,
        baseUrl: config.baseUrl,
      })}\n`,
    );
  } else {
    server.registerTool(
      "camunda_server_info",
      {
        title: "Configuration problem",
        description: "Report why this server cannot reach a Camunda engine. Fix the setting it names in the MCP client configuration, then restart.",
        inputSchema: {},
        annotations: { readOnlyHint: true },
      },
      async () => ok({ configured: false, error: { code: configError?.code, message: configError?.message, hint: configError?.hint } }),
    );
    process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), server: SERVER_NAME, event: "config_error", message: configError?.message, hint: configError?.hint })}\n`);
  }

  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), server: SERVER_NAME, event: "fatal", message: (error as Error).message })}\n`);
  process.exit(1);
});
