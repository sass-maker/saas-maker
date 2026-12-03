import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { toolResultSchema } from "../contracts.js";
import { buildServer } from "../server.js";

const publication = {
  source: "Product Hunt",
  sourceUrl: "https://www.producthunt.com/",
  revision: "catalog-state-2026-10-10",
  collectedAt: null,
  via: "ph-catalog Parquet · verified SQLite index",
  viaUrl: "/api/files/ph/producthunt-full.parquet",
  note: "Pinned public snapshot.",
};
const full = {
  slug: "δύο",
  name: "Public Calendar",
  tagline: null,
  description: "A".repeat(900),
  website_url: null,
  categories: ["Productivity", "Calendars"],
  producthunt_url: "https://www.producthunt.com/products/example",
};
const { description, ...publicFields } = full;
const preview = { ...publicFields, description_excerpt: description.slice(0, 320) };
const pageCursor = `${publication.revision}.4000`;

test("TechData discovers full Product Hunt reads and preserves provenance and cursor semantics through MCP", async () => {
  const requests: URL[] = [];
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("techdata", async (input, init) => {
    const url = new URL(String(input));
    requests.push(url);
    assert.equal(url.origin, "https://data.highsignal.app");
    assert.equal(new Headers(init?.headers).has("Authorization"), false);
    if (url.searchParams.get("q") === "unavailable") {
      return Response.json({ error: "ph_index_unavailable" }, { status: 503 });
    }
    if (url.pathname === "/api/ph/search") {
      return Response.json({ rows: [preview], cursor: null, provenance: publication });
    }
    if (url.pathname === "/api/ph/product") return Response.json({ data: full, provenance: publication });
    assert.equal(url.pathname, "/api/ph/export-page");
    const requestedCursor = url.searchParams.get("cursor");
    return Response.json({
      rows: requestedCursor ? [full] : [],
      cursor: url.searchParams.get("q") === "repeat" || !requestedCursor ? pageCursor : null,
      provenance: publication,
    });
  });
  const client = new Client({ name: "techdata-product-hunt-index-proof", version: "1" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    const tools = (await client.listTools()).tools.map(({ name }) => name);
    for (const name of [
      "browse_product_hunt_catalog", "get_product_hunt_product", "search_full_product_hunt",
      "export_full_product_hunt_page", "get_full_product_hunt_record",
    ]) assert.ok(tools.includes(name));
    const read = async (name: string, args: Record<string, unknown>) =>
      toolResultSchema.parse((await client.callTool({ name, arguments: args })).structuredContent);
    const filters = { q: "calendar", categories: ["Productivity", "Calendars"], website: "no" };
    const matches = await read("search_full_product_hunt", { ...filters, limit: 1 });
    assert.deepEqual(matches.items, [preview]);
    assert.deepEqual(matches.sourceEvidence?.provenance, publication);
    assert.equal(matches.nextCursor, null);
    assert.deepEqual(requests[0]?.searchParams.getAll("category"), filters.categories);
    assert.equal(requests[0]?.searchParams.get("website"), "no");
    const empty = await read("export_full_product_hunt_page", filters);
    assert.deepEqual(empty.items, []);
    assert.equal(empty.hasMore, true);
    assert.equal(empty.nextCursor, pageCursor);
    const exported = await read("export_full_product_hunt_page", { ...filters, cursor: empty.nextCursor });
    assert.deepEqual(exported.items, [full]);
    assert.equal(exported.nextCursor, null);
    assert.equal(exported.truncated, false);
    assert.equal(requests[2]?.searchParams.get("cursor"), pageCursor);

    const found = await read("get_full_product_hunt_record", { slug: full.slug });
    assert.deepEqual(found.item, full);
    assert.equal(requests[3]?.searchParams.get("slug"), full.slug);
    const mismatch = await read("get_full_product_hunt_record", { slug: "unexpected-alias" });
    assert.equal(mismatch.error?.code, "invalid_upstream_response");
    const repeated = await read("export_full_product_hunt_page", { q: "repeat", cursor: pageCursor });
    assert.equal(repeated.error?.code, "invalid_upstream_response");
    const unavailable = await read("search_full_product_hunt", { q: "unavailable" });
    assert.equal(unavailable.error?.code, "upstream_unavailable");
  } finally {
    await client.close();
    await server.close();
  }
});
