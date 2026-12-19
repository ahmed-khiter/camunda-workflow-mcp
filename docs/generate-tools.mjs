#!/usr/bin/env node
/**
 * Render docs/TOOLS.md from docs/tool-contract.json.
 *
 * The contract is emitted by the server itself (scripts/emit-schemas.mjs), so
 * this reference cannot describe a tool that does not exist or miss one that
 * does. Run after any tool change:
 *
 *   node scripts/emit-schemas.mjs > docs/tool-contract.json
 *   node docs/generate-tools.mjs
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const contractPath = join(here, "tool-contract.json");
const contract = JSON.parse(readFileSync(contractPath, "utf8"));

function typeOf(schema) {
  if (!schema) return "any";
  if (schema.enum) return schema.enum.map((value) => `"${value}"`).join(" | ");
  if (schema.anyOf) return schema.anyOf.map(typeOf).join(" | ");
  if (schema.oneOf) return schema.oneOf.map(typeOf).join(" | ");
  if (schema.type === "array") return `${typeOf(schema.items)}[]`;
  if (schema.type === "object" && schema.additionalProperties) return "object";
  if (schema.type === "object") return "object";
  if (schema.type === "integer") return "integer";
  return schema.type ?? "any";
}

function describe(schema) {
  const parts = [];
  if (schema.description) parts.push(schema.description);
  if (schema.default !== undefined) parts.push(`Default: \`${JSON.stringify(schema.default)}\`.`);
  if (schema.enum) parts.push(`One of: ${schema.enum.map((value) => `\`${value}\``).join(", ")}.`);
  if (schema.type === "array" && schema.items?.description) parts.push(`Each item: ${schema.items.description}`);
  return parts.join(" ").replace(/\|/g, "\\|");
}

const lines = [];
lines.push(`# ${contract.toolCount} tools`);
lines.push("");
lines.push("Generated from `docs/tool-contract.json`, which is emitted by the running server.");
lines.push("Do not edit by hand: change the tool, then re-run the two commands at the top of `docs/generate-tools.mjs`.");
lines.push("");
lines.push("Read tools are registered in every mode. Write tools appear only when `MCP_MODE=read-write`;");
lines.push("this reference lists all of them and marks which are writes.");
lines.push("");
lines.push("| Tool | Kind | What it does |");
lines.push("| --- | --- | --- |");
for (const tool of contract.tools) {
  const kind = tool.annotations?.readOnlyHint === false ? "write" : "read";
  const firstSentence = (tool.description ?? "").split(/(?<=\.)\s/)[0] ?? "";
  lines.push(`| [\`${tool.name}\`](#${tool.name.replace(/_/g, "-")}) | ${kind} | ${firstSentence.replace(/\|/g, "\\|")} |`);
}
lines.push("");

for (const tool of contract.tools) {
  const properties = tool.inputSchema?.properties ?? {};
  const required = new Set(tool.inputSchema?.required ?? []);
  const kind = tool.annotations?.readOnlyHint === false ? "write" : "read";

  lines.push(`## \`${tool.name}\``);
  lines.push("");
  if (tool.title) lines.push(`**${tool.title}** · ${kind}`);
  lines.push("");
  lines.push(tool.description ?? "");
  lines.push("");
  if (Object.keys(properties).length === 0) {
    lines.push("_No parameters._");
  } else {
    lines.push("| Parameter | Type | Required | Description |");
    lines.push("| --- | --- | --- | --- |");
    for (const [name, schema] of Object.entries(properties)) {
      lines.push(`| \`${name}\` | \`${typeOf(schema)}\` | ${required.has(name) ? "yes" : "no"} | ${describe(schema)} |`);
    }
  }
  lines.push("");
  if (kind === "write") {
    lines.push("> Write tool. It defaults to `apply: \"preview\"` and only changes anything when called with `apply: \"execute\"` and the `expectedHash` from that preview. Every attempt is written to the audit log.");
    lines.push("");
  }
}

writeFileSync(join(here, "TOOLS.md"), `${lines.join("\n")}\n`, "utf8");
process.stdout.write(`wrote docs/TOOLS.md with ${contract.toolCount} tools\n`);
