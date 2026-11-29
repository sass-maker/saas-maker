# Free AI local MCP

This local, read-only stdio server discovers Free AI's public model catalogue.
It calls only the anonymous `GET https://ai-gateway.sassmaker.com/v1/models`
endpoint. It does not read environment variables, use credentials, call model
inference, start a network listener, or change any MCP client configuration.

## Tools

- `list_free_ai_models`: retrieves one catalogue snapshot, applies optional
  text/provider/type/capability filters, and returns a bounded page. The public
  endpoint has no pagination; `total`, `offset`, and `hasMore` describe the
  locally filtered snapshot. Limits are 1–50 and the response is capped at 1
  MB.
- `get_free_ai_model`: retrieves the same public snapshot and returns a record
  only when its `id` exactly matches the requested ID. There is no per-model
  source route.

Model fields, including health and routing fields, are passed through the
published schema. Capability and routing values are source-declared, not
independently verified. `retrievedAt` is when this local server fetched the
catalogue, not when Free AI last updated it. The source may take several seconds
to respond because it includes live routing state.

## Run

Requires Node.js 22+ and the pinned dependencies installed by the containing
`apps/mcp` package. Set the MCP client command to the absolute path of `index.mjs`
with no arguments. For example:

```json
{
  "mcpServers": {
    "free-ai": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/saas-maker/apps/mcp/local/free-ai/index.mjs"]
    }
  }
}
```

No client configuration is modified by the build or verification commands.

## Verify

From `apps/mcp`:

```sh
pnpm check
pnpm run check:free-ai-local
```

The focused tests use an in-memory MCP transport and stubbed public response.
The smoke command starts the actual stdio server as a child process and calls
the live anonymous endpoint through MCP list and exact-lookup calls.
