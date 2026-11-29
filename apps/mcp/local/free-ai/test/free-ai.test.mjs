import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createFreeAiServer, fetchModels, FREE_AI_MODELS_URL } from "../index.mjs";

const model = (overrides = {}) => ({
  id: "test-chat-model",
  type: "chat",
  provider: "provider-one",
  model: "model-one",
  reasoning: "none",
  native_reasoning: false,
  tool_calling: true,
  json_mode: true,
  vision: false,
  context_window: 8192,
  max_output_tokens: 2048,
  supports_streaming: true,
  cooldown_until: 0,
  success_rate: 0.75,
  headroom: 1,
  evaluation_weight: 0.8,
  evaluation_sample_count: 12,
  evaluated_at: "2026-11-29T00:00:00.000Z",
  enabled: true,
  automatic_routing: true,
  ...overrides,
});

test("model fetch is anonymous GET and returns exact upstream catalog fields", async () => {
  const retrievedAt = new Date("2026-11-30T00:00:00.000Z");
  const fetchImpl = async (url, init) => {
    assert.equal(url, FREE_AI_MODELS_URL);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(new Headers(init.headers).get("authorization"), null);
    assert.equal(new Headers(init.headers).get("cookie"), null);
    return Response.json({ data: [model()] });
  };
  const result = await fetchModels(fetchImpl, () => retrievedAt);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].id, "test-chat-model");
  assert.deepEqual(result.source, {
    service: "Free AI",
    url: FREE_AI_MODELS_URL,
    retrievedAt: retrievedAt.toISOString(),
  });
});

test("local MCP tools filter and page a fetched snapshot and use exact IDs", async () => {
  const rows = [
    model({ id: "chat-one", provider: "groq", tool_calling: true }),
    model({ id: "chat-two", provider: "mistral", tool_calling: false }),
    model({ id: "embed-one", type: "embedding", provider: "voyage", model: "embedder", dimensions: 1024 }),
  ];
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return Response.json({ data: rows });
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFreeAiServer({ fetchImpl, now: () => new Date("2026-11-30T00:00:00.000Z") });
  const client = new Client({ name: "free-ai-local-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const listed = await client.callTool({ name: "list_free_ai_models", arguments: { type: "chat", tool_calling: true, limit: 1, offset: 0 } });
    const result = listed.structuredContent;
    assert.deepEqual(result.items.map(({ id }) => id), ["chat-one"]);
    assert.equal(result.total, 1);
    assert.equal(result.hasMore, false);
    assert.equal(result.source.url, FREE_AI_MODELS_URL);
    assert.equal(result.items[0].tool_calling, true);

    const page = await client.callTool({ name: "list_free_ai_models", arguments: { q: "chat", limit: 1, offset: 1 } });
    assert.deepEqual(page.structuredContent.items.map(({ id }) => id), ["chat-two"]);
    assert.equal(page.structuredContent.total, 2);
    assert.equal(page.structuredContent.hasMore, false);

    const embedding = await client.callTool({ name: "list_free_ai_models", arguments: { type: "embedding", limit: 1 } });
    assert.deepEqual(embedding.structuredContent.items.map(({ id }) => id), ["embed-one"]);
    assert.equal(embedding.structuredContent.items[0].dimensions, 1024);

    const detail = await client.callTool({ name: "get_free_ai_model", arguments: { id: "embed-one" } });
    assert.equal(detail.structuredContent.item.id, "embed-one");
    assert.equal(detail.structuredContent.item.type, "embedding");
    const badLimit = await client.callTool({ name: "list_free_ai_models", arguments: { limit: 51 } });
    assert.equal(badLimit.isError, true);
    const badId = await client.callTool({ name: "get_free_ai_model", arguments: { id: "#" } });
    assert.equal(badId.isError, true);
    const missing = await client.callTool({ name: "get_free_ai_model", arguments: { id: "not-present" } });
    assert.equal(missing.isError, true);
    assert.equal(calls, 5);
  } finally {
    await client.close();
    await server.close();
  }
});

test("malformed public catalogue records fail closed", async () => {
  await assert.rejects(() => fetchModels(async () => Response.json({ data: [{ id: "incomplete" }] })), /Invalid input/u);
  await assert.rejects(() => fetchModels(async () => Response.json({ error: "unavailable" }, { status: 503 })), /HTTP 503/u);
});
