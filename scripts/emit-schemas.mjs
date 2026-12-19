/**
 * Emit the tool contract as JSON, straight from the running server.
 *
 *   node scripts/emit-schemas.mjs > docs/tool-contract.json
 *
 * The point is that the published contract cannot drift from the code: it is
 * what the server itself reports over the MCP protocol, not a copy.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
  env: {
    ...process.env,
    // A placeholder is enough: listing tools never contacts the engine.
    CAMUNDA_BASE_URL: process.env.CAMUNDA_BASE_URL ?? "http://localhost:9999",
    KEYCLOAK_BASE_URL: process.env.KEYCLOAK_BASE_URL ?? "http://localhost:9999",
    KEYCLOAK_CLIENT_ID: process.env.KEYCLOAK_CLIENT_ID ?? "contract",
    KEYCLOAK_CLIENT_SECRET: process.env.KEYCLOAK_CLIENT_SECRET ?? "contract",
    MCP_MODE: "read-write",
    MCP_AUDIT_LOG: "false",
  },
  stderr: "pipe",
});

const client = new Client({ name: "contract-emitter", version: "0.0.0" });
await client.connect(transport);
const listed = await client.listTools();

const contract = {
  generatedAt: new Date().toISOString(),
  generatedBy: "scripts/emit-schemas.mjs",
  toolCount: listed.tools.length,
  tools: listed.tools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    annotations: tool.annotations,
    inputSchema: tool.inputSchema,
  })),
};

process.stdout.write(`${JSON.stringify(contract, null, 2)}\n`);
await client.close();
