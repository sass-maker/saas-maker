# Free AI local MCP

This local, read-only stdio server discovers Free AI's public model catalogue.
It reads the anonymous public model catalogue, current routing status, provider statistics, a published benchmark fixture, and the aggregate routing ledger at
`https://ai-gateway.sassmaker.com`. It does not read environment variables, use
credentials, call model inference, start a network listener, or change any MCP
client configuration.

## Tools

Use one option at a time. For example, call `free_ai_models` with
`{"list":{"limit":5}}` or `{"detail":{"id":"model-id"}}`. For `free_ai_routing`
choose `status`, `providers` or `ledger`. The benchmark remains separate.
Existing clients can still use the original operation names below.

- `list_free_ai_models`: retrieves one catalogue snapshot, applies optional
  text/provider/type/capability filters, and returns a bounded page. The public
  endpoint has no pagination; `total`, `offset`, and `hasMore` describe the
  locally filtered snapshot. Limits are 1–50 and the response is capped at 1
  MB.
- `get_free_ai_model`: retrieves the same public snapshot and returns a record
  only when its `id` exactly matches the requested ID. There is no per-model
  source route.
- `get_free_ai_routing_ledger`: fetches aggregate routing data for exactly one
  of the supported public project IDs (`meme-lab` or `knowledge-base`) over a
  1–7 day window (2 days by default). The endpoint response is bounded to 1 MB.
  Results include the requested project and window, source generation time,
  aggregate counts, and the source's privacy fields. An empty cohort stays
  visible as zero counts with `coverage: "empty"`; it does not prove service
  health or describe activity outside the requested window.

- `get_free_ai_routing_status`: returns the public fallback order, model status,
  latency, headroom, and cooldown without running model inference.
- `get_free_ai_provider_stats`: reads the public status table, ordered by
  attempts. Results include active and total models, attempts, success rate,
  average latency, and public quota status. Missing values are null, including
  success and latency for providers with zero recorded attempts.
- `get_free_ai_benchmark_optimizer`: reads the public Benchmark & Cost Optimizer
  fixture, including the model matrix, workload routes, example experiments,
  cost basis, and fixture generation time.

Model fields, including health and routing fields, are passed through the
published schema. Capability and routing values are source-declared, not
independently verified. `retrievedAt` is when this local server fetched the
catalogue, not when Free AI last updated it. The source may take several seconds
to respond because it includes live routing state. Ledger queries are fixed to
the public gateway origin and always include one supported `project_id`; they
never query an all-project aggregate.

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
the live anonymous endpoint through MCP list, exact-lookup, and explicitly
scoped two-day ledger calls for both supported projects. It reports the source's
observed counts and coverage without assuming either is empty.
