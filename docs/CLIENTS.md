# Connecting a client

The server is one command with environment variables; every MCP client wraps that in its own shape. Copy the block for your client.

Published package: `@ahmed-khiter/camunda-workflow-mcp@1.0.0` on npm. `npx -y @ahmed-khiter/camunda-workflow-mcp@1.0.0` runs it without installing anything.

> Pin the version. `npx -y @ahmed-khiter/camunda-workflow-mcp` always takes the newest release; a pinned version is what your team tested.

## Claude Desktop

Config file:

| OS | Path |
| --- | --- |
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| Linux | `~/.config/Claude/claude_desktop_config.json` |

```json
{
  "mcpServers": {
    "camunda": {
      "command": "npx",
      "args": ["-y", "@ahmed-khiter/camunda-workflow-mcp@1.0.0"],
      "env": {
        "CAMUNDA_BASE_URL": "http://localhost:8080",
        "CAMUNDA_VERSION": "auto",
        "MCP_MODE": "read-only"
      }
    }
  }
}
```

Restart Claude Desktop after editing. The tools appear under the tools menu; if they do not, check the client's MCP log — the server writes one JSON line to stderr on startup and on any configuration problem.

## Claude Code

Add it with the CLI:

```bash
claude mcp add camunda \
  --env CAMUNDA_BASE_URL=http://localhost:8080 \
  --env CAMUNDA_VERSION=auto \
  --env MCP_MODE=read-write \
  -- npx -y @ahmed-khiter/camunda-workflow-mcp@1.0.0
```

Or commit a project-scoped `.mcp.json` at the repo root so the whole team gets it:

```json
{
  "mcpServers": {
    "camunda": {
      "command": "npx",
      "args": ["-y", "@ahmed-khiter/camunda-workflow-mcp@1.0.0"],
      "env": {
        "CAMUNDA_BASE_URL": "http://localhost:8080",
        "CAMUNDA_VERSION": "auto",
        "MCP_MODE": "read-only"
      }
    }
  }
}
```

With a secured engine, add the credentials to the same `env` block:

```json
"env": {
  "CAMUNDA_BASE_URL": "https://camunda.internal.example",
  "CAMUNDA_AUTH": "oauth",
  "CAMUNDA_TOKEN_URL": "https://id.example.com/realms/corp/protocol/openid-connect/token",
  "CAMUNDA_CLIENT_ID": "camunda-mcp",
  "CAMUNDA_CLIENT_SECRET": "<from your secret store>",
  "MCP_MODE": "read-only"
}
```

## Cursor

Global: `~/.cursor/mcp.json`. Project: `.cursor/mcp.json` in the repo.

```json
{
  "mcpServers": {
    "camunda": {
      "command": "npx",
      "args": ["-y", "@ahmed-khiter/camunda-workflow-mcp@1.0.0"],
      "env": {
        "CAMUNDA_BASE_URL": "http://localhost:8080",
        "CAMUNDA_VERSION": "auto",
        "MCP_MODE": "read-only"
      }
    }
  }
}
```

Cursor reads the same `mcpServers` shape as Claude Desktop, so the block above is interchangeable between them.

## Any other client

Any client that can start a stdio MCP server works. It needs:

- `command`: `npx`
- `args`: `["-y", "@ahmed-khiter/camunda-workflow-mcp@1.0.0"]`
- `env`: the variables above
- transport: stdio

If the client wants an HTTP server instead, run the package behind your own proxy; this package speaks stdio only.

## Which mode to choose

| Situation | `MCP_MODE` |
| --- | --- |
| Investigating an incident, answering questions, reading state | `read-only` |
| Deploying processes or starting instances from the assistant | `read-write` |

In `read-only` the write tools are **not registered at all**, so the model cannot see them or try them. That is a stronger guarantee than a refusal at call time, and it is the default.

## Verifying the connection

Ask: *"What Camunda am I connected to?"* — the answer comes from `camunda_server_info` and should name your engine version and the resolved version (7 or 8). If it answers with a configuration error instead, the message names the exact variable to fix.
