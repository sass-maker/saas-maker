import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServerForApp } from "../server.js";
import { paths } from "../paths.js";
import { toolResultSchema } from "../contracts.js";

const origin = "https://paths.significanthobbies.com";
const rows = [
  ["jose", "José", "Music", "Creators", 18, "source_verified", 0, "Piano debut"],
  ["sam", "Sam", "Chess", null, null, "not_independently_audited", null, "First tournament"],
];

test("Paths tools read only bounded fixed public exports and preserve uncertainty", async t => {
  const requests: string[] = [];
  const server = buildServerForApp(paths, {
    readProcessEnvironment: false,
    fetchImpl: async (url, init) => {
      assert.equal(init?.method, "GET");
      assert.equal(new Headers(init?.headers).get("authorization"), null);
      assert.equal(init?.redirect, "manual");
      const href = String(url);
      requests.push(href);
      assert.ok(href.startsWith(origin + "/data/mcp/v1/"));
      if (href.endsWith("index.json")) return Response.json(rows);
      return Response.json({
        id: href.endsWith("/sam.json") ? "sam" : "jose", name: "Example", field: "Music", age: null,
        cohort: null, annotations: null, auditDate: null, audit: "not_independently_audited",
        sources: ["https://example.org/evidence"], timeline: [{ title: "First", description: "A debut" }],
        context: [], milestone: "A debut", unrelated: "never return",
      });
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "paths-test", version: "1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  const { tools } = await client.listTools();
  assert.equal(tools.length, 5);
  assert.ok(tools.every(tool => tool.annotations?.readOnlyHint && !tool.annotations.destructiveHint));
  const call = async (name: string, args = {}) => toolResultSchema.parse((await client.callTool({ name, arguments: args })).structuredContent);
  assert.equal((await call("search_lives", { q: "jose", family_support: 0 })).items?.[0]?.name, "José");
  assert.equal((await call("search_lives", { min_age: 0 })).total, 1);
  assert.equal((await call("search_lives", { limit: 1 })).nextOffset, 1);
  assert.equal((await call("search_lives", { offset: 1 })).items?.[0]?.id, "sam");
  assert.deepEqual((await call("find_patterns", { group_by: "family_support" })).item?.counts, [{value: 0, count: 1}, {value: null, count: 1}]);
  assert.equal((await call("random_life", { field: "Chess" })).item?.id, "sam");
  const response = await client.callTool({ name: "get_life", arguments: { id: "sam" } });
  const life = toolResultSchema.parse(response.structuredContent);
  const [text] = response.content as Array<{ text: string }>;
  assert.deepEqual(JSON.parse(text!.text), life);
  assert.ok(life.sourceEvidence && life.item?.annotations === null && !("unrelated" in life.item));
  assert.deepEqual((await call("compare_lives", { ids: ["sam", "jose"] })).items?.map(p => p.id), ["sam", "jose"]);
  assert.equal((await call("get_life", { id: "wrong" })).error?.code, "invalid_upstream_response");
  const before = requests.length;
  for (const [name, args] of [["get_life", { id: "../other" }], ["compare_lives", { ids: ["sam", "sam"] }], ["search_lives", { limit: 21 }], ["find_patterns", { min_age: 25, max_age: 18 }]] as const) {
    assert.ok((await client.callTool({ name, arguments: args })).isError);
  }
  assert.equal(requests.length, before);
});
