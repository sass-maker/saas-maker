import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createFreeAiServer, FREE_AI_BENCHMARK_URL } from "../index.mjs";

test("benchmark MCP projects the anonymous fixture and rejects unexpected live data", async () => {
  const fixture = {
    ok: true,
    source: "fixture",
    fixture_id: "sample-fixture",
    generated_at: "2026-12-02T12:00:00.000Z",
    privacy: { stores_prompt_text: false, uses_synthetic_benchmarks: true },
    cost_basis: { unit: "usd_per_1m_output_tokens", note: "Fixture cost basis" },
    workloads: [{ id: "general", label: "General", prompt_class: "short", description: "Short requests" }],
    candidates: [{
      id: "sample-model", model: "sample-model", provider: "sample-provider", quality_tier: "medium",
      cost_usd_per_1m_tokens: 0, latency_ms_p50: 200, latency_ms_p90: 500, success_rate: 0.85,
      cooldown_until: 0, status: "available", headroom: 1, score: 0.7,
    }],
    routes_by_workload: [{
      workload_id: "general", recommended: {
        id: "sample-model", model: "sample-model", provider: "sample-provider", reason: "Fixture recommendation",
      }, alternates: [],
    }],
    experiments: [{
      id: "example", label: "Example", recorded_at: "2026-12-02T00:00:00.000Z", change: "", notes: "",
      metrics: { avg_success_rate: 0.85, avg_latency_ms: 200, estimated_cost_usd_per_1k_req: 0, fallback_rate: 0 },
    }],
  };
  let source = "fixture";
  const fetchImpl = async (url, init) => {
    assert.equal(url, FREE_AI_BENCHMARK_URL);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("authorization"), null);
    assert.equal(new Headers(init.headers).get("cookie"), null);
    return Response.json({
      ...fixture, source, privateField: "omit this value",
      candidates: fixture.candidates.map((candidate) => ({ ...candidate, rawEvent: "omit this value" })),
    });
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFreeAiServer({ fetchImpl, now: () => new Date("2026-12-02T15:00:00.000Z") });
  const client = new Client({ name: "free-ai-benchmark-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const getBenchmark = () => client.callTool({ name: "get_free_ai_benchmark_optimizer", arguments: {} });
    const result = await getBenchmark();
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, {
      source: { service: "Free AI", url: FREE_AI_BENCHMARK_URL, retrievedAt: "2026-12-02T15:00:00.000Z" },
      benchmark: fixture,
    });
    source = "live";
    assert.equal((await getBenchmark()).isError, true);
  } finally {
    await client.close();
    await server.close();
  }
});
