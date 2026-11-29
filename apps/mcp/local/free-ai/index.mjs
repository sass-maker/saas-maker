import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

export const FREE_AI_MODELS_URL = "https://ai-gateway.sassmaker.com/v1/models";
export const MAX_MODEL_RESPONSE_BYTES = 1_000_000;
const MAX_LIMIT = 50;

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

async function readBoundedJson(response, maximumBytes = MAX_MODEL_RESPONSE_BYTES) {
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
        throw new Error("Free AI model catalogue exceeded the 1 MB response bound.");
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
  const payload = await readBoundedJson(response);
  const rows = z.object({ data: z.array(modelSchema).max(200) }).parse(payload).data;
  return {
    rows,
    source: { service: "Free AI", url: FREE_AI_MODELS_URL, retrievedAt: now().toISOString() },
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
    { capabilities: { tools: {} }, instructions: "Local read-only discovery of Free AI's anonymous public model catalogue. These tools only issue GET https://ai-gateway.sassmaker.com/v1/models; they never call inference or use credentials. Capability and live routing fields are returned as the source publishes them, not independently verified. The source has no pagination; list filters and offsets are applied to each retrieved catalogue snapshot. retrievedAt is local retrieval time, not source update time." },
  );

  server.registerTool("list_free_ai_models", {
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

  server.registerTool("get_free_ai_model", {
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
