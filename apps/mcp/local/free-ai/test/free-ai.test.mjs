import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  createFreeAiServer,
  fetchModels,
  fetchRoutingLedger,
  fetchRoutingStatus,
  FREE_AI_MODELS_URL,
  FREE_AI_PROVIDER_STATS_URL,
  FREE_AI_ROUTING_LEDGER_URL,
  FREE_AI_ROUTING_STATUS_URL,
} from "../index.mjs";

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
    const listed = await client.callTool({ name: "free_ai_models", arguments: { list: { type: "chat", tool_calling: true, limit: 1, offset: 0 } } });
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

    const detail = await client.callTool({ name: "free_ai_models", arguments: { detail: { id: "embed-one" } } });
    assert.equal(detail.structuredContent.item.id, "embed-one");
    assert.equal(detail.structuredContent.item.type, "embedding");
    const badLimit = await client.callTool({ name: "list_free_ai_models", arguments: { limit: 51 } });
    assert.equal(badLimit.isError, true);
    const badId = await client.callTool({ name: "get_free_ai_model", arguments: { id: "#" } });
    assert.equal(badId.isError, true);
    const missing = await client.callTool({ name: "get_free_ai_model", arguments: { id: "not-present" } });
    assert.equal(missing.isError, true);
    for (const args of [{}, {list:{},detail:{id:"embed-one"}}, {list:{limit:51}}, {list:{},other:{}}]) {
      const invalid = await client.callTool({name:"free_ai_models",arguments:args});
      assert.equal(invalid.isError,true);
    }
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

test("routing status is anonymous and preserves the reported fallback order", async () => {
  const summary = { fallback_ready: true, available_models: 1, configured_models: 2, top_provider: "groq" };
  const row = {
    rank: 1, id: "chat-one", provider: "groq", model: "model-one", status: "available",
    success_rate: 1, headroom: 0.9, avg_latency_ms: 120, cooldown_until: 0, reasons: [],
  };
  const routing = { ok: true, generated_at: "2026-12-01T09:00:00.000Z", summary, fallback_order: [row] };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFreeAiServer({ fetchImpl: async (url, init) => {
    assert.equal(url, FREE_AI_ROUTING_STATUS_URL);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(new Headers(init.headers).has("authorization"), false);
    return Response.json({ ...routing, fallback_order: [{ ...row, daily_used: 17 }] });
  } });
  const client = new Client({ name: "free-ai-routing-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name: "free_ai_routing", arguments: { status: {} } });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent.routing, routing);
    assert.equal(result.structuredContent.source.url, FREE_AI_ROUTING_STATUS_URL);
  } finally {
    await client.close();
    await server.close();
  }
  await assert.rejects(
    () => fetchRoutingStatus(async () => Response.json({ ok: true })),
    /Invalid input/u,
  );
});

test("routing ledger is fixed-origin, explicitly project-scoped, bounded, and preserves empty cohorts", async () => {
  const emptyLedger = {
    ok: true,
    generated_at: "2026-12-01T09:39:16.874Z",
    days: 2,
    project_id: "knowledge-base",
    privacy: { stores_prompt_text: false, stores_request_ids: false },
    summary: {
      total_requests: 0, successful_requests: 0, failed_requests: 0,
      success_rate: 0, avg_latency_ms: 0, avg_attempts: 0, fallback_rate: 0,
    },
    upstream_attempts: {
      coverage: "empty", reported_attempts: 0, recorded_attempts: 0,
      successful_attempts: 0, failed_attempts: 0, unknown_outcome_attempts: 0,
      unreconciled_requests: 0, by_provider: [],
    },
    by_prompt_class: [], by_outcome: [], by_model: [], by_quota_signature: [],
    top_fallback_signatures: [],
  };
  const populatedLedger = {
    ...emptyLedger,
    generated_at: "2026-12-01T09:40:00.000Z",
    project_id: "meme-lab",
    summary: {
      total_requests: 3, successful_requests: 2, failed_requests: 1,
      success_rate: 2 / 3, avg_latency_ms: 400, avg_attempts: 1.5, fallback_rate: 0.25,
    },
    upstream_attempts: {
      coverage: "complete", reported_attempts: 3, recorded_attempts: 3,
      successful_attempts: 2, failed_attempts: 1, unknown_outcome_attempts: 0,
      unreconciled_requests: 0,
      by_provider: [{ provider: "fixture-provider", recorded_attempts: 3, successful_attempts: 2,
        failed_attempts: 1, unknown_outcome_attempts: 0 }],
    },
    by_prompt_class: [{ key: "text", requests: 3, successful: 2, failed: 1,
      success_rate: 2 / 3, avg_latency_ms: 400, avg_attempts: 1.5, fallback_rate: 0.25 }],
    by_outcome: [{ key: "ok", requests: 2, successful: 2, failed: 0,
      success_rate: 1, avg_latency_ms: 300, avg_attempts: 1, fallback_rate: 0 }],
    by_model: [{ key: "fixture-provider:model-a", requests: 3, successful: 2, failed: 1,
      success_rate: 2 / 3, avg_latency_ms: 400, avg_attempts: 1.5, fallback_rate: 0.25 }],
    by_quota_signature: [],
    top_fallback_signatures: [{ signature: "fixture-signature", requests: 1,
      success_rate: 1, avg_latency_ms: 800, fallback_rate: 1 }],
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(String(url));
    const parsed = new URL(url);
    assert.equal(parsed.origin, "https://ai-gateway.sassmaker.com");
    assert.equal(parsed.pathname, "/v1/routing/ledger");
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.body, undefined);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("cookie"), null);
    assert.equal(parsed.searchParams.get("days"), "2");
    if (parsed.searchParams.get("project_id") === "meme-lab") return Response.json(populatedLedger);
    if (parsed.searchParams.get("project_id") === "knowledge-base") return Response.json(emptyLedger);
    assert.fail("unexpected project scope");
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFreeAiServer({ fetchImpl, now: () => new Date("2026-12-01T09:41:00.000Z") });
  const client = new Client({ name: "free-ai-routing-ledger-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(({ name }) => name), [
      "free_ai_models", "free_ai_routing", "get_free_ai_benchmark_optimizer",
    ]);
    const populated = await client.callTool({
      name: "free_ai_routing", arguments: { ledger: { project_id: "meme-lab", days: 2 } },
    });
    assert.notEqual(populated.isError, true);
    assert.equal(populated.structuredContent.source.service, "Free AI");
    assert.equal(populated.structuredContent.source.url,
      `${FREE_AI_ROUTING_LEDGER_URL}?project_id=meme-lab&days=2`);
    assert.equal(populated.structuredContent.ledger.project_id, "meme-lab");
    assert.equal(populated.structuredContent.ledger.summary.total_requests, 3);
    assert.equal(populated.structuredContent.ledger.by_model[0].key, "fixture-provider:model-a");
    assert.deepEqual(populated.structuredContent.ledger.privacy,
      { stores_prompt_text: false, stores_request_ids: false });

    const empty = await client.callTool({
      name: "get_free_ai_routing_ledger", arguments: { project_id: "knowledge-base" },
    });
    assert.notEqual(empty.isError, true);
    assert.equal(empty.structuredContent.ledger.project_id, "knowledge-base");
    assert.equal(empty.structuredContent.ledger.days, 2);
    assert.equal(empty.structuredContent.ledger.summary.total_requests, 0);
    assert.equal(empty.structuredContent.ledger.upstream_attempts.coverage, "empty");
    assert.deepEqual(empty.structuredContent.ledger.by_model, []);

    const badProject = await client.callTool({
      name: "get_free_ai_routing_ledger", arguments: { project_id: "all-projects" },
    });
    assert.equal(badProject.isError, true);
    const badWindow = await client.callTool({
      name: "get_free_ai_routing_ledger", arguments: { project_id: "meme-lab", days: 8 },
    });
    assert.equal(badWindow.isError, true);
    assert.equal(calls.length, 2, "invalid requests must not issue any network call");
    assert.deepEqual(calls, [
      `${FREE_AI_ROUTING_LEDGER_URL}?project_id=meme-lab&days=2`,
      `${FREE_AI_ROUTING_LEDGER_URL}?project_id=knowledge-base&days=2`,
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("routing ledger fails closed on upstream scope mismatch or invalid response schema", async () => {
  const mismatch = async () => Response.json({
    ok: true,
    generated_at: "2026-12-01T00:00:00.000Z",
    days: 2,
    project_id: "knowledge-base",
  });
  await assert.rejects(
    () => fetchRoutingLedger("meme-lab", 2, mismatch),
    /Invalid input/u,
  );
  const wrongWindow = async () => Response.json({ ok: true, project_id: "meme-lab", days: 1 });
  await assert.rejects(
    () => fetchRoutingLedger("meme-lab", 2, wrongWindow),
    /Invalid input/u,
  );
  await assert.rejects(
    () => fetchRoutingLedger("meme-lab", 2, async () => Response.json({
      ...validEmptyLedger(), days: 1,
    })),
    /different project or time window/u,
  );
  await assert.rejects(
    () => fetchRoutingLedger("meme-lab", 2, async () => new Response("x".repeat(1_000_001))),
    /routing ledger exceeded the 1 MB response bound/u,
  );
});

function validEmptyLedger() {
  return {
    ok: true,
    generated_at: "2026-12-01T00:00:00.000Z",
    days: 2,
    project_id: "meme-lab",
    privacy: { stores_prompt_text: false, stores_request_ids: false },
    summary: { total_requests: 0, successful_requests: 0, failed_requests: 0,
      success_rate: 0, avg_latency_ms: 0, avg_attempts: 0, fallback_rate: 0 },
    upstream_attempts: { coverage: "empty", reported_attempts: 0, recorded_attempts: 0,
      successful_attempts: 0, failed_attempts: 0, unknown_outcome_attempts: 0,
      unreconciled_requests: 0, by_provider: [] },
    by_prompt_class: [], by_outcome: [], by_model: [], by_quota_signature: [],
    top_fallback_signatures: [],
  };
}

test("provider stats expose only the public status table and preserve unavailable measurements", async () => {
  const fetchImpl = async (url, init) => {
    assert.equal(url, FREE_AI_PROVIDER_STATS_URL);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(new Headers(init.headers).get("authorization"), null);
    assert.equal(new Headers(init.headers).get("cookie"), null);
    return Response.json({
      stats: [
        { provider: "idle", total_models: 2, active_models: 1, total_attempts: 0, success_rate: 0, avg_latency_ms: 0 },
        { provider: "used", total_models: 5, active_models: 4, total_attempts: 12, success_rate: 0.75,
          avg_latency_ms: 118.5, failure_breakdown: { example: 1 } },
        { provider: "incomplete", total_models: 1, total_attempts: 3, success_rate: 1.1 },
      ],
      quotas: {
        used: { status: "limited", remaining: 2, limit: 10, reason: "upstream diagnostic detail" },
        offTable: { status: "ready" },
      },
    });
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFreeAiServer({ fetchImpl, now: () => new Date("2026-12-02T15:00:00.000Z") });
  const client = new Client({ name: "free-ai-provider-stats-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.find(({ name }) => name === "free_ai_routing").annotations.readOnlyHint, true);
    const result = await client.callTool({ name: "free_ai_routing", arguments: { providers: {} } });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, {
      source: { service: "Free AI", url: FREE_AI_PROVIDER_STATS_URL, retrievedAt: "2026-12-02T15:00:00.000Z" },
      items: [
        { provider: "used", total_models: 5, active_models: 4, total_attempts: 12, success_rate: 0.75,
          avg_latency_ms: 118.5, quota: { status: "limited", remaining: 2, limit: 10 } },
        { provider: "incomplete", total_models: 1, active_models: null, total_attempts: 3, success_rate: null,
          avg_latency_ms: null, quota: null },
        { provider: "idle", total_models: 2, active_models: 1, total_attempts: 0, success_rate: null,
          avg_latency_ms: null, quota: null },
      ],
    });
  } finally {
    await client.close();
    await server.close();
  }
});
