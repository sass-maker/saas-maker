import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const directory = fileURLToPath(new URL("..", import.meta.url));
const entrypoint = resolve(directory, "index.mjs");
const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  LANG: process.env.LANG ?? "C",
};
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entrypoint],
  cwd: directory,
  env,
  stderr: "inherit",
});
const client = new Client({ name: "free-ai-local-protocol-smoke", version: "1.0.0" });

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name), [
    "list_free_ai_models", "get_free_ai_model", "get_free_ai_routing_ledger", "get_free_ai_routing_status",
    "get_free_ai_provider_stats",
    "get_free_ai_benchmark_optimizer",
  ]);
  const listed = await client.callTool({ name: "list_free_ai_models", arguments: { limit: 5 } });
  assert.equal(listed.isError, undefined);
  const result = listed.structuredContent;
  assert.equal(result.source.url, "https://ai-gateway.sassmaker.com/v1/models");
  assert.ok(result.items.length > 0, "live public model list is non-empty");
  assert.ok(result.total >= result.items.length);
  const id = result.items[0].id;
  const detail = await client.callTool({ name: "get_free_ai_model", arguments: { id } });
  assert.equal(detail.isError, undefined);
  assert.equal(detail.structuredContent.item.id, id);
  const routingStatus = await client.callTool({ name: "get_free_ai_routing_status", arguments: {} });
  assert.equal(routingStatus.isError, undefined);
  assert.equal(routingStatus.structuredContent.source.url, "https://ai-gateway.sassmaker.com/v1/routing/status");
  assert.ok(Array.isArray(routingStatus.structuredContent.routing.fallback_order));
  const providerStats = await client.callTool({ name: "get_free_ai_provider_stats", arguments: {} });
  assert.equal(providerStats.isError, undefined);
  const providerTable = providerStats.structuredContent;
  assert.equal(providerTable.source.url, "https://ai-gateway.sassmaker.com/v1/stats/providers");
  assert.ok(providerTable.items.length > 0, "live public provider table is non-empty");
  const benchmarkResult = await client.callTool({ name: "get_free_ai_benchmark_optimizer", arguments: {} });
  assert.equal(benchmarkResult.isError, undefined);
  assert.equal(benchmarkResult.structuredContent.source.url, "https://ai-gateway.sassmaker.com/v1/benchmark/optimizer");
  const benchmark = benchmarkResult.structuredContent.benchmark;
  assert.equal(benchmark.source, "fixture");
  assert.equal(benchmark.privacy.uses_synthetic_benchmarks, true);
  assert.ok(benchmark.workloads.length && benchmark.candidates.length);
  const ledgers = [];
  for (const project_id of ["meme-lab", "knowledge-base"]) {
    const response = await client.callTool({
      name: "get_free_ai_routing_ledger",
      arguments: { project_id, days: 2 },
    });
    assert.equal(response.isError, undefined);
    assert.equal(response.structuredContent.ledger.project_id, project_id);
    assert.equal(response.structuredContent.ledger.days, 2);
    assert.deepEqual(response.structuredContent.ledger.privacy, {
      stores_prompt_text: false,
      stores_request_ids: false,
    });
    ledgers.push({
      project_id,
      days: response.structuredContent.ledger.days,
      totalRequests: response.structuredContent.ledger.summary.total_requests,
      attemptCoverage: response.structuredContent.ledger.upstream_attempts.coverage,
      source: response.structuredContent.source.url,
      retrievedAt: response.structuredContent.source.retrievedAt,
    });
  }
  console.log(JSON.stringify({
    tools: tools.map(({ name }) => name),
    modelCatalogue: { listCount: result.items.length, total: result.total, exactLookup: id,
      source: result.source.url, retrievedAt: result.source.retrievedAt },
    routingLedgers: ledgers,
    benchmark: {
      workloadCount: benchmark.workloads.length,
      candidateCount: benchmark.candidates.length,
      recommendationCount: benchmark.routes_by_workload.length,
      experimentCount: benchmark.experiments.length,
      fixture: benchmark.source,
    },
    providerStats: { count: providerTable.items.length, source: providerTable.source.url },
    routingStatus: {
      fallbackCount: routingStatus.structuredContent.routing.fallback_order.length,
      generatedAt: routingStatus.structuredContent.routing.generated_at,
    },
  }));
} finally {
  await client.close();
}
