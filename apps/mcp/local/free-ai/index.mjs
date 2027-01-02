import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { benchmarkFixtureSchema } from "./benchmark.mjs";

export const FREE_AI_ROUTING_STATUS_URL = "https://ai-gateway.sassmaker.com/v1/routing/status";
export const FREE_AI_MODELS_URL = "https://ai-gateway.sassmaker.com/v1/models";
export const FREE_AI_ROUTING_LEDGER_URL = "https://ai-gateway.sassmaker.com/v1/routing/ledger";
export const FREE_AI_PROVIDER_STATS_URL = "https://ai-gateway.sassmaker.com/v1/stats/providers";
export const FREE_AI_BENCHMARK_URL = "https://ai-gateway.sassmaker.com/v1/benchmark/optimizer";
export const MAX_MODEL_RESPONSE_BYTES = 1_000_000;
const MAX_LIMIT = 50;
const LEDGER_PROJECT_IDS = ["meme-lab", "knowledge-base"];
const MAX_ROUTING_LEDGER_RESPONSE_BYTES = MAX_MODEL_RESPONSE_BYTES;

const modelSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.enum(["chat", "embedding"]),
  provider: z.string().min(1).max(120),
  model: z.string().min(1).max(240),
  reasoning: z.string().max(120),
  native_reasoning: z.boolean(),
  tool_calling: z.boolean(),
  json_mode: z.boolean(),
  vision: z.boolean(),
  context_window: z.number().nonnegative(),
  max_output_tokens: z.number().nonnegative(),
  supports_streaming: z.boolean(),
  cooldown_until: z.number().nonnegative(),
  success_rate: z.number().min(0).max(1),
  headroom: z.number().nonnegative(),
  evaluation_weight: z.number().nonnegative(),
  evaluation_sample_count: z.number().int().nonnegative(),
  evaluated_at: z.string().nullable(),
  enabled: z.boolean(),
  automatic_routing: z.boolean(),
  dimensions: z.number().int().positive().optional(),
  supports_dimensions: z.boolean().optional(),
  aliases: z.array(z.string().max(240)).max(20).optional(),
  priority: z.number().optional(),
});

const listInput = {
  q: z.string().trim().min(1).max(120).optional(),
  type: z.enum(["chat", "embedding"]).optional(),
  provider: z.string().trim().min(1).max(120).optional(),
  tool_calling: z.boolean().optional(),
  json_mode: z.boolean().optional(),
  native_reasoning: z.boolean().optional(),
  vision: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  enabled: z.boolean().optional(),
  automatic_routing: z.boolean().optional(),
  limit: z.number().int().min(1).max(MAX_LIMIT).default(20),
  offset: z.number().int().min(0).max(200).default(0),
};

const resultBase = z.object({
  source: z.object({ service: z.literal("Free AI"), url: z.string().url(), retrievedAt: z.string().datetime() }),
});
const listOutput = resultBase.extend({
  items: z.array(modelSchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive().max(MAX_LIMIT),
  offset: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
const detailOutput = resultBase.extend({ item: modelSchema });

const ledgerBreakdownSchema = z.object({
  key: z.string(),
  requests: z.number().nonnegative(),
  successful: z.number().nonnegative(),
  failed: z.number().nonnegative(),
  success_rate: z.number().min(0).max(1),
  avg_latency_ms: z.number().nonnegative(),
  avg_attempts: z.number().nonnegative(),
  fallback_rate: z.number().min(0).max(1),
});
const routingLedgerSchema = z.object({
  ok: z.literal(true),
  generated_at: z.string().datetime(),
  days: z.number().int().min(1).max(7),
  window_start: z.string().optional(),
  window_end_exclusive: z.string().optional(),
  project_id: z.enum(LEDGER_PROJECT_IDS),
  privacy: z.object({
    stores_prompt_text: z.literal(false),
    stores_request_ids: z.literal(false),
  }),
  summary: z.object({
    total_requests: z.number().nonnegative(),
    successful_requests: z.number().nonnegative(),
    failed_requests: z.number().nonnegative(),
    success_rate: z.number().min(0).max(1),
    avg_latency_ms: z.number().nonnegative(),
    avg_attempts: z.number().nonnegative(),
    fallback_rate: z.number().min(0).max(1),
  }),
  upstream_attempts: z.object({
    coverage: z.enum(["empty", "complete", "incomplete"]),
    reported_attempts: z.number().nonnegative(),
    recorded_attempts: z.number().nonnegative(),
    successful_attempts: z.number().nonnegative(),
    failed_attempts: z.number().nonnegative(),
    unknown_outcome_attempts: z.number().nonnegative(),
    unreconciled_requests: z.number().nonnegative(),
    by_provider: z.array(z.object({
      provider: z.string(),
      recorded_attempts: z.number().nonnegative(),
      successful_attempts: z.number().nonnegative(),
      failed_attempts: z.number().nonnegative(),
      unknown_outcome_attempts: z.number().nonnegative(),
    })),
  }),
  by_prompt_class: z.array(ledgerBreakdownSchema),
  by_outcome: z.array(ledgerBreakdownSchema),
  by_model: z.array(ledgerBreakdownSchema),
  by_quota_signature: z.array(ledgerBreakdownSchema),
  top_fallback_signatures: z.array(z.object({
    signature: z.string(),
    requests: z.number().nonnegative(),
    success_rate: z.number().min(0).max(1),
    avg_latency_ms: z.number().nonnegative(),
    fallback_rate: z.number().min(0).max(1),
  })),
});
const routingLedgerOutput = resultBase.extend({ ledger: routingLedgerSchema });

const routingStatusSchema = z.object({
  ok: z.literal(true),
  generated_at: z.string().datetime(),
  summary: z.object({
    fallback_ready: z.boolean(),
    available_models: z.number().int().nonnegative(),
    configured_models: z.number().int().nonnegative(),
    top_provider: z.string().max(120).nullable(),
  }),
  fallback_order: z.array(z.object({
    rank: z.number().int().positive(),
    id: z.string().min(1).max(200),
    provider: z.string().min(1).max(120),
    model: z.string().min(1).max(240),
    status: z.string().min(1).max(80),
    success_rate: z.number().min(0).max(1),
    headroom: z.number().nonnegative(),
    avg_latency_ms: z.number().nonnegative(),
    cooldown_until: z.number().nonnegative(),
    reasons: z.array(z.string().max(240)).max(30),
  })).max(200),
});
const routingStatusOutput = resultBase.extend({ routing: routingStatusSchema });

const reportedNumber = z.number().nonnegative().nullable().catch(null);
const providerStatsSchema = z.object({
  provider: z.string().trim().min(1).max(120),
  total_models: reportedNumber,
  active_models: reportedNumber,
  total_attempts: reportedNumber,
  success_rate: z.number().min(0).max(1).nullable().catch(null),
  avg_latency_ms: reportedNumber,
});
const publicQuotaSchema = z.object({
  status: z.string().trim().min(1).max(80).nullable().catch(null),
  remaining: reportedNumber,
  limit: reportedNumber,
}).nullable().catch(null);
const providerStatsPayload = z.object({
  stats: z.array(providerStatsSchema).max(200),
  quotas: z.record(z.string(), publicQuotaSchema).catch({}),
});
const providerStatsOutput = resultBase.extend({
  items: z.array(providerStatsSchema.extend({ quota: publicQuotaSchema })),
});

const benchmarkOutput = resultBase.extend({ benchmark: benchmarkFixtureSchema });

async function readBoundedJson(response, maximumBytes = MAX_MODEL_RESPONSE_BYTES, label = "Free AI response") {
  if (!response.body) throw new Error("Free AI returned an empty response.");
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximumBytes) {
        await reader.cancel();
        throw new Error(`${label} exceeded the 1 MB response bound.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

export async function fetchModels(fetchImpl = fetch, now = () => new Date()) {
  const response = await fetchImpl(FREE_AI_MODELS_URL, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Free AI model catalogue is unavailable (HTTP ${response.status}).`);
  const payload = await readBoundedJson(response, MAX_MODEL_RESPONSE_BYTES, "Free AI model catalogue");
  const rows = z.object({ data: z.array(modelSchema).max(200) }).parse(payload).data;
  return {
    rows,
    source: { service: "Free AI", url: FREE_AI_MODELS_URL, retrievedAt: now().toISOString() },
  };
}

export async function fetchRoutingStatus(fetchImpl = fetch, now = () => new Date()) {
  const response = await fetchImpl(FREE_AI_ROUTING_STATUS_URL, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Free AI routing status is unavailable (HTTP ${response.status}).`);
  const routing = routingStatusSchema.parse(
    await readBoundedJson(response, MAX_MODEL_RESPONSE_BYTES, "Free AI routing status"),
  );
  return {
    routing,
    source: { service: "Free AI", url: FREE_AI_ROUTING_STATUS_URL, retrievedAt: now().toISOString() },
  };
}

async function fetchProviderStats(fetchImpl, now) {
  const response = await fetchImpl(FREE_AI_PROVIDER_STATS_URL, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Free AI provider stats are unavailable (HTTP ${response.status}).`);
  const { stats, quotas } = providerStatsPayload.parse(
    await readBoundedJson(response, MAX_MODEL_RESPONSE_BYTES, "Free AI provider stats"),
  );
  const items = stats
    .sort((a, b) => (b.total_attempts ?? 0) - (a.total_attempts ?? 0))
    .map((row) => {
      const hasAttempts = row.total_attempts > 0;
      return {
        ...row,
        success_rate: hasAttempts ? row.success_rate : null,
        avg_latency_ms: hasAttempts ? row.avg_latency_ms : null,
        quota: Object.hasOwn(quotas, row.provider) ? quotas[row.provider] : null,
      };
    });
  return {
    items,
    source: { service: "Free AI", url: FREE_AI_PROVIDER_STATS_URL, retrievedAt: now().toISOString() },
  };
}

export async function fetchRoutingLedger(projectId, days = 2, fetchImpl = fetch, now = () => new Date()) {
  if (!LEDGER_PROJECT_IDS.includes(projectId)) {
    throw new Error("Choose an explicitly supported project ID: meme-lab or knowledge-base.");
  }
  if (!Number.isInteger(days) || days < 1 || days > 7) {
    throw new Error("Free AI routing ledger days must be an integer from 1 to 7.");
  }
  const url = new URL(FREE_AI_ROUTING_LEDGER_URL);
  url.searchParams.set("project_id", projectId);
  url.searchParams.set("days", String(days));
  const response = await fetchImpl(url.toString(), {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Free AI routing ledger is unavailable (HTTP ${response.status}).`);
  const ledger = routingLedgerSchema.parse(
    await readBoundedJson(response, MAX_ROUTING_LEDGER_RESPONSE_BYTES, "Free AI routing ledger"),
  );
  if (ledger.project_id !== projectId || ledger.days !== days) {
    throw new Error("Free AI routing ledger returned a different project or time window.");
  }
  return {
    ledger,
    source: { service: "Free AI", url: url.toString(), retrievedAt: now().toISOString() },
  };
}

function matches(model, args) {
  const query = typeof args.q === "string" ? args.q.trim().toLocaleLowerCase() : "";
  if (query && ![model.id, model.provider, model.model].some((value) => value.toLocaleLowerCase().includes(query))) return false;
  if (args.type !== undefined && model.type !== args.type) return false;
  if (args.provider !== undefined && model.provider !== args.provider) return false;
  for (const field of ["native_reasoning", "tool_calling", "json_mode", "vision", "enabled", "automatic_routing"]) {
    if (args[field] !== undefined && model[field] !== args[field]) return false;
  }
  return true;
}

function toolResponse(structuredContent) {
  return {
    content: [{ type: "text", text: "Retrieved a bounded public Free AI model catalogue result." }],
    structuredContent,
  };
}

export function createFreeAiServer({ fetchImpl = fetch, now = () => new Date() } = {}) {
  const server = new McpServer(
    { name: "fleet-free-ai-local-readonly", version: "0.1.0" },
    { capabilities: { tools: {} }, instructions: "Local read-only access to Free AI's anonymous public model catalogue, current routing status, provider statistics, the published benchmark fixture, and project-scoped aggregate routing ledger. These tools issue only fixed-origin GET requests to ai-gateway.sassmaker.com; they never call inference or use credentials. The ledger is limited to explicit meme-lab and knowledge-base project IDs and at most seven days. Its privacy fields state that prompt text and request IDs are not stored. An empty cohort means no matching aggregate rows were returned for that requested window; it does not establish service health or activity outside the window. Model capabilities and routing fields are source-declared, not independently verified." },
  );

  const operations = new Map();
  function operation(name, config, run) {
    // Cached calls still use the original SDK validation and handler.
    server.registerTool(name, config, run);
    operations.set(name, { config, run });
  }

  operation("list_free_ai_models", {
    title: "List Free AI models",
    description: "List models from Free AI's anonymous public /v1/models catalogue. Filter by exact provider, model type, text, or published capabilities/status. Offset and limit page the current retrieved snapshot because the source endpoint itself has no pagination. Capability and routing fields are source-declared, not independently verified.",
    inputSchema: listInput,
    outputSchema: listOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (rawArgs) => {
    const args = rawArgs;
    const { rows, source } = await fetchModels(fetchImpl, now);
    const filtered = rows.filter((model) => matches(model, args));
    const limit = args.limit ?? 20;
    const offset = args.offset ?? 0;
    const items = filtered.slice(offset, offset + limit);
    return toolResponse(listOutput.parse({ source, items, total: filtered.length, limit, offset, hasMore: offset + items.length < filtered.length }));
  });

  operation("get_free_ai_model", {
    title: "Get Free AI model",
    description: "Look up one model by exact public catalogue ID. The full catalogue is retrieved and matched locally because Free AI publishes no per-model lookup endpoint. Capability and routing fields are source-declared, not independently verified.",
    inputSchema: { id: z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9._:/-]+$/) },
    outputSchema: detailOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ id }) => {
    const { rows, source } = await fetchModels(fetchImpl, now);
    const item = rows.find((model) => model.id === id);
    if (!item) throw new Error("No exact model ID was found in the current public catalogue.");
    return toolResponse(detailOutput.parse({ source, item }));
  });

  operation("get_free_ai_routing_ledger", {
    title: "Get Free AI project routing ledger",
    description: "Read Free AI's public aggregate routing ledger for exactly one supported project (meme-lab or knowledge-base) and a bounded 1–7 day window. This fixed-origin GET never calls inference and returns no prompt text or request IDs. An empty coverage cohort is shown as empty with its requested project, window, and zero counts; it is not evidence that the service is healthy or that there was no traffic outside that window.",
    inputSchema: {
      project_id: z.enum(LEDGER_PROJECT_IDS),
      days: z.number().int().min(1).max(7).default(2),
    },
    outputSchema: routingLedgerOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ project_id, days }) => {
    const { source, ledger } = await fetchRoutingLedger(project_id, days, fetchImpl, now);
    return toolResponse(routingLedgerOutput.parse({ source, ledger }));
  });

  operation("get_free_ai_routing_status", {
    title: "Get Free AI routing status",
    description: "Read Free AI's current public fallback order and each model's reported status, latency, headroom, reasons, and cooldown. This GET calls no model and uses no provider quota. Status is reported by the source at its generation time.",
    inputSchema: {},
    outputSchema: routingStatusOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async () => {
    const result = routingStatusOutput.parse(await fetchRoutingStatus(fetchImpl, now));
    return {
      content: [{ type: "text", text: "Retrieved Free AI's current public routing status." }],
      structuredContent: result,
    };
  });

  operation("get_free_ai_provider_stats", {
    title: "Get Free AI provider statistics",
    description: "Read the public provider table from the Free AI status page. Returns model availability, routing attempts, success rates, average latency, and public quota status in descending attempt order. Missing measurements and latency or success without attempt history are null. This GET runs no model inference.",
    inputSchema: {},
    outputSchema: providerStatsOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async () => {
    const result = providerStatsOutput.parse(await fetchProviderStats(fetchImpl, now));
    return {
      content: [{ type: "text", text: "Retrieved Free AI's public provider statistics." }],
      structuredContent: result,
    };
  });

  operation("get_free_ai_benchmark_optimizer", {
    title: "Get Free AI benchmark and workload routing fixture",
    description: "Read the public Benchmark & Cost Optimizer fixture. Returns model comparisons, workload route recommendations, published experiment examples, and the cost basis. These are synthetic benchmark examples with the fixture's generation timestamp.",
    inputSchema: {},
    outputSchema: benchmarkOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async () => {
    const response = await fetchImpl(FREE_AI_BENCHMARK_URL, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error("Free AI benchmark fixture is unavailable (HTTP " + response.status + ").");
    const benchmark = benchmarkFixtureSchema.parse(
      await readBoundedJson(response, MAX_MODEL_RESPONSE_BYTES, "Free AI benchmark fixture"),
    );
    return {
      content: [{ type: "text", text: "Retrieved Free AI's published synthetic benchmark fixture." }],
      structuredContent: {
        source: { service: "Free AI", url: FREE_AI_BENCHMARK_URL, retrievedAt: now().toISOString() },
        benchmark,
      },
    };
  });

  const tools = [];
  function group(name, title, members) {
    const options = Object.entries(members).map(([key, target]) => {
      const { config, run } = operations.get(target);
      return { key, run, config, schema: z.strictObject(config.inputSchema).describe(config.description) };
    });
    const inputSchema = z.strictObject(Object.fromEntries(options.map(({key, schema}) => [key, schema.optional()])));
    const description = title + ". Supply exactly one named option with its arguments.";
    const annotations = options[0].config.annotations;
    server.registerTool(name, { title, description, inputSchema, annotations }, async args => {
      const selected = options.filter(({key}) => Object.hasOwn(args, key));
      if (selected.length !== 1) throw new Error("Supply exactly one supported option.");
      const {key, run, config} = selected[0];
      const response = await run(args[key]);
      config.outputSchema.parse(response.structuredContent);
      return response;
    });
    tools.push({ name, title, description, annotations, inputSchema: {
      ...z.toJSONSchema(inputSchema, { io: "input" }), minProperties: 1, maxProperties: 1,
    }});
  }
  group("free_ai_models", "Browse Free AI models or inspect one by ID", {
    list: "list_free_ai_models", detail: "get_free_ai_model",
  });
  group("free_ai_routing", "Inspect routing status, providers or the public project ledger", {
    status: "get_free_ai_routing_status", providers: "get_free_ai_provider_stats", ledger: "get_free_ai_routing_ledger",
  });
  const benchmark = "get_free_ai_benchmark_optimizer";
  const {config} = operations.get(benchmark);
  tools.push({ ...config, name: benchmark, inputSchema: {type:"object",properties:{}},
    outputSchema: z.toJSONSchema(config.outputSchema) });
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  return server;
}

export async function runServer() {
  const server = createFreeAiServer();
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runServer().catch((error) => {
    console.error("Free AI local MCP failed to start.", error instanceof Error ? error.message : "unknown error");
    process.exitCode = 1;
  });
}
