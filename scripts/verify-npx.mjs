#!/usr/bin/env node
/**
 * Verify the published package: install it from the registry, start it over
 * stdio, and call one tool.
 *
 *   CAMUNDA_BASE_URL=http://localhost:8080 node scripts/verify-npx.mjs
 *
 * Optional: PACKAGE_VERSION to pin a different version (default 1.0.0).
 */

import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const pkg = "@ahmed-khiter/camunda-workflow-mcp";
const version = process.env.PACKAGE_VERSION ?? "1.0.0";

if (!process.env.CAMUNDA_BASE_URL) {
  console.error("Set CAMUNDA_BASE_URL to a reachable engine before running this check.");
  process.exit(1);
}

console.log(`starting npx -y ${pkg}@${version} …`);
const transport = new StdioClientTransport({
  command: "npx",
  args: ["-y", `${pkg}@${version}`],
  env: { ...process.env, MCP_MODE: process.env.MCP_MODE ?? "read-only", MCP_AUDIT_LOG: "false" },
  stderr: "inherit",
  cwd: tmpdir(),
});

const client = new Client({ name: "verify-npx", version: "0.0.0" });
await client.connect(transport);

const tools = await client.listTools();
console.log(`tools registered: ${tools.tools.length}`);
console.log(`  ${tools.tools.map((tool) => tool.name).join(", ")}`);

const response = await client.callTool({ name: "camunda_server_info", arguments: {} });
const body = JSON.parse(response.content.find((part) => part.type === "text").text);
console.log("camunda_server_info:");
console.log(JSON.stringify(body, null, 2));

await client.close();

const ok = body.ok === true && (body.version === "7" || body.version === "8");
console.log(ok ? "\nPASS: the published package starts and answers." : "\nFAIL: the published package did not answer correctly.");
process.exit(ok ? 0 : 1);
