import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { APP_DEFINITIONS, type AppId, normalizeToolResult } from "../apps.js";
import { toolResultSchema } from "../contracts.js";
import { ConnectionError } from "../errors.js";
import { ReadClient } from "../http.js";
import { sanitize, sanitizationTruncated } from "../sanitize.js";
import { buildServer, buildServerForApp } from "../server.js";
import { renderTabularPage, toJSON } from "../tabular-export.js";

test("large nested research rows stay intact when compact JSON fits", () => {
  const papers = Array.from({ length: 100 }, (_, index) => ({
    id: `paper-${index}`,
    source: { title: "public source ".repeat(8), category: "reading" },
  }));
  const rows = [{ papers }];
  const columns = [{ id: "papers", value: (row: { papers: typeof papers }) => row.papers }];
  assert.ok(toJSON(rows, columns, {}).length > 20_000);
  const page = renderTabularPage(rows, columns, "json", {});
  assert.equal(page.rowCount, 1);
  assert.ok(page.content.length <= 20_000);
  assert.deepEqual(JSON.parse(page.content).rows, rows);
});

test("High Signal discovers public editions and pages only the requested edition section", async () => {
  const requests: string[] = [];
  const brief = {
    editionDate: "2026-12-01", region: "europe", timeZone: "Asia/Kolkata", publishStatus: "published",
    categoryStates: { stocks: { status: "ready" } },
    news: Array.from({ length: 53 }, (_, i) => ({
      id: `story-${i}`, source_references: [{ url: "https://example.test/evidence" }],
    })),
    stocks: [{ id: "signal-one" }],
    readerEdition: {
      news: [{ story: { id: "editorial-story" }, related: [{ id: "related-story" }] }],
      signals: [{ id: "selected-signal" }],
      ideas: [],
      trends: [],
    },
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("high-signal", async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.highsignal.app");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    assert.equal(new Headers(init?.headers).has("cookie"), false);
    requests.push(url.pathname + url.search);
    if (url.pathname === "/brief/dates") {
      return Response.json({ dates: [{ date: "2026-12-01" }, { date: "2026-11-30" }] });
    }
    if (url.searchParams.get("date") === "2026-10-01") {
      return Response.json({ error: "history_verification_required" }, { status: 403 });
    }
    return Response.json(brief);
  });
  const client = new Client({ name: "high-signal-brief-editions", version: "1" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    const call = async (name: string, args: Record<string, unknown>) =>
      toolResultSchema.parse((await client.callTool({ name, arguments: args })).structuredContent);
    const editions = await call("list_public_brief_dates", { limit: 1 });
    assert.deepEqual(editions.items, [{ date: "2026-12-01" }]);
    assert.equal(editions.total, 2);
    assert.equal(editions.nextOffset, 1);
    const exact = await call("get_daily_brief", { region: "europe", date: "2026-12-01" });
    assert.equal(exact.item?.editionDate, "2026-12-01");
    assert.equal(exact.item?.region, "europe");
    const picked = await call("browse_daily_brief_section", { section: "news", region: "europe", date: "2026-12-01" });
    assert.deepEqual(picked.items, brief.readerEdition.news);
    assert.equal(picked.total, 1);
    const full = await call("browse_daily_brief_section", { section: "news", view: "full", region: "europe", date: "2026-12-01", offset: 50, limit: 2 });
    assert.deepEqual(full.items, brief.news.slice(50, 52));
    assert.equal(full.nextOffset, 52);
    assert.equal(full.total, 53);
    const signals = await call("browse_daily_brief_section", { section: "signals", view: "full", region: "europe" });
    assert.deepEqual(signals.items, brief.stocks);
    assert.deepEqual(signals.sourceEvidence?.brief, {
      editionDate: "2026-12-01", region: "europe", timeZone: "Asia/Kolkata", publishStatus: "published",
      categoryState: { status: "ready" }, section: "signals", view: "full",
    });

    const protectedResult = await call("browse_daily_brief_section", { section: "news", date: "2026-10-01" });
    assert.equal(protectedResult.error?.code, "unauthorized");
    const wrongEdition = await call("get_daily_brief", { date: "2026-12-02" });
    assert.equal(wrongEdition.error?.code, "invalid_upstream_response");
    const invalidDate = await client.callTool({ name: "get_daily_brief", arguments: { date: "2026-11-31" } });
    assert.equal(invalidDate.isError, true);
    assert.deepEqual(requests, [
      "/brief/dates",
      "/brief/daily?region=europe&date=2026-12-01",
      "/brief/daily?region=europe&date=2026-12-01",
      "/brief/daily?region=europe&date=2026-12-01",
      "/brief/daily?region=europe",
      "/brief/daily?date=2026-10-01",
      "/brief/daily?date=2026-12-02",
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("TechData research exports apply workbench filters and keep row attribution", async () => {
  const provenance = {
    source: "Research Papers", sourceUrl: "https://papers.highsignal.app", via: "public export",
    viaUrl: "https://papers.highsignal.app/data/top_papers.json",
    collectedAt: null, fetchedAt: "2026-12-01T14:11:00Z",
  };
  const calls: string[] = [];
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  const server = buildServer("techdata", async (input) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://data.highsignal.app");
    calls.push(url.pathname + url.search);
    const records: Record<string, unknown> = {
      papers: { total: 9, rows: [{ id: "paper-4", title: "Paper", submitted_date: "2021-05-01", authors: ["Name"] }] },
      paths: { rows: [
        { id: "health", title: "Health", tags: ["evaluation"], tracks: ["basic"], difficulty: "easy", papers: [{ title: "Measure small effects" }] },
        { id: "second", title: "Second", tags: ["evaluation"], tracks: ["basic"], difficulty: "easy", papers: [{ title: "Measure large effects" }] },
        { id: "unrelated", title: "Measure", tags: ["other"], tracks: ["basic"], difficulty: "hard" },
      ] },
      "cited-works": { rows: [
        { title: "Smaller", primary_topic: "Methods", publication_year: 2020, global_citations: 7, in_corpus_citations: 2 },
        { title: "Larger", primary_topic: "Methods", publication_year: 2020, global_citations: 8, in_corpus_citations: 3 },
        { title: "Other year", primary_topic: "Methods", publication_year: 2022, global_citations: 20 },
      ] },
      authors: { rows: [
        { author: "Áda Example", n_papers: 7, sum_citations: 15, top_arxiv_ids: ["2301.00001"] },
        { author: "Other", n_papers: 8, sum_citations: 18, top_arxiv_ids: ["2301.00002"] },
      ] },
    };
    return Response.json({ data: records[url.pathname.split("/").at(-1)!], provenance, freshness: { papers: "current" }, missing: [] });
  });
  const client = new Client({ name: "techdata-research-export", version: "1" });
  await Promise.all([client.connect(transport), server.connect(peer)]);
  const call = async (name: string, args: Record<string, unknown>) =>
    toolResultSchema.parse((await client.callTool({ name, arguments: args })).structuredContent);
  try {
    const paper = await call("export_public_papers", {
      format: "json", list: ["hot", "sleepers"], category: ["cs.AI", "cs.LG"], year: "2020..2024",
      sort: "citation_count:desc", limit: 1, offset: 3,
    });
    assert.equal(paper.ok, true);
    assert.equal(paper.nextOffset, 4);
    assert.equal(paper.total, 9);
    const paperFile = JSON.parse(String(paper.item?.content));
    assert.equal(paperFile.rows[0].year, 2021);
    assert.deepEqual(paperFile.meta.filters.list, ["hot", "sleepers"]);
    assert.equal(paperFile.rows[0].license, "CC-BY 4.0");
    assert.equal(paperFile.rows[0].viaUrl, provenance.viaUrl);

    const path = await call("export_paper_reading_paths", {
      q: "measure", track: ["basic"], tag: ["evaluation"], sort: "title:desc", limit: 1, format: "json",
    });
    assert.equal(path.nextOffset, 1);
    assert.equal(JSON.parse(String(path.item?.content)).rows[0].id, "second");
    const cited = await call("export_top_cited_works", {
      topic: ["Methods"], year: ["2020"], sort: "global_citations:desc", format: "json",
    });
    assert.equal(cited.total, 2);
    assert.deepEqual(JSON.parse(String(cited.item?.content)).rows.map((row: { title: string }) => row.title), ["Larger", "Smaller"]);
    const author = await call("export_top_research_authors", { q: "Ada", paper: ["2301.00001"] });
    assert.equal(author.item?.rowCount, 1);
    assert.match(String(author.item?.content), /Áda Example,7,15/u);
    assert.match(String(author.item?.content), /CC-BY 4\.0/u);
    assert.deepEqual(calls, [
      "/api/papers/papers?year=2020..2024&sort=citation_count%3Adesc&limit=1&offset=3&list=hot&list=sleepers&category=cs.AI&category=cs.LG",
      "/api/papers/paths", "/api/papers/cited-works", "/api/papers/authors",
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("TechData podcast exports preserve filters, bounded claim windows, and verified names", async () => {
  const sourceOrigin = "https://data.highsignal.app";
  const upstream = "https://api.podcasts.highsignal.app";
  const publicEvidence = {
    source: "High Signal Podcasts",
    sourceUrl: "https://podcasts.highsignal.app",
    via: "public API",
    viaUrl: `${upstream}/api/sources?limit=1&offset=1`,
    collectedAt: null,
    fetchedAt: "2026-12-01T13:55:00.000Z",
  };
  const checkedRequests: string[] = [];
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("techdata", async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, sourceOrigin);
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    const path = url.pathname + url.search;
    checkedRequests.push(path);
    let data: Record<string, unknown>;
    if (url.pathname.endsWith("/episodes")) {
      data = { total: 3, sources: [{ id: "e2", title: "=title", publishedAt: "2026-11-28", sourceUrl: "https://example.test/episode" }] };
    } else if (url.pathname.endsWith("/people")) {
      data = { total: 1, people: [{ slug: "speaker", name: "Public Name", org: "Research Lab", claimCount: 2, sourceCount: 1 }] };
    } else if (url.searchParams.get("q") === "long") {
      data = { claims: ["long-1", "long-2"].map((id) => ({ id, assertion: "public ".repeat(1800) })) };
    } else {
      data = {
        claims: [
          { id: "c1", assertion: "No verified attribution", attributionStatus: "speaker_unverified", personSlug: "discard-this", personName: "Unverified Fixture" },
          { id: "c2", assertion: "Verified attribution", attributionStatus: "verified_speaker", personSlug: "speaker", personName: "Public Name" },
        ],
      };
    }
    return Response.json({ data, provenance: publicEvidence });
  });
  const client = new Client({ name: "techdata-podcast-exports", version: "1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const call = async (name: string, args: Record<string, unknown>) =>
      toolResultSchema.parse((await client.callTool({ name, arguments: args })).structuredContent);
    const episodes = await call("export_podcast_episodes", { show: "demo", limit: 1, offset: 1 });
    assert.equal(episodes.ok, true);
    assert.equal(episodes.nextOffset, 2);
    assert.equal(episodes.total, 3);
    assert.match(String(episodes.item?.content), /'=title/u);
    assert.equal((episodes.item?.meta as { fetchedAt?: string }).fetchedAt, publicEvidence.fetchedAt);

    const speakers = await call("export_podcast_speakers", { q: "lab", format: "json" });
    assert.equal(speakers.ok, true);
    const speakerRows = JSON.parse(String(speakers.item?.content)).rows;
    assert.deepEqual(speakerRows.map(({ slug, claimCount }: { slug: string; claimCount: number }) => [slug, claimCount]), [["speaker", 2]]);

    const first = await call("export_podcast_claims", { type: "observation", limit: 1, format: "json" });
    assert.equal(first.ok, true);
    assert.equal(first.total, undefined);
    assert.equal(first.nextOffset, 1);
    const claimExport = JSON.parse(String(first.item?.content));
    assert.equal(claimExport.meta.availableInSearchWindow, 2);
    assert.equal(claimExport.rows[0].speaker, "unverified speaker");
    assert.equal(claimExport.rows[0].personSlug, null);
    assert.doesNotMatch(String(first.item?.content), /Unverified Fixture|discard-this/u);
    const second = await call("export_podcast_claims", { type: "observation", offset: 1, limit: 1 });
    assert.equal(second.nextOffset, null);
    assert.match(String(second.item?.content), /Public Name,speaker,verified_speaker/u);
    const absent = await call("export_podcast_claims", { type: "observation", offset: 2 });
    assert.equal(absent.error?.code, "not_found");

    const bounded = await call("export_podcast_claims", { q: "long", limit: 2, format: "json" });
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.nextOffset, 1);
    const boundedContent = JSON.parse(String(bounded.item?.content));
    assert.equal(boundedContent.meta.rowCount, 1);
    assert.deepEqual(boundedContent.rows.map((row: { id: string }) => row.id), ["long-1"]);
    const resumed = await call("export_podcast_claims", { q: "long", limit: 2, offset: 1, format: "json" });
    assert.equal(resumed.nextOffset, null);
    assert.deepEqual(JSON.parse(String(resumed.item?.content)).rows.map((row: { id: string }) => row.id), ["long-2"]);

    assert.deepEqual(checkedRequests, [
      "/api/podcasts/episodes?show=demo&limit=1&offset=1",
      "/api/podcasts/people?q=lab&limit=20&offset=0",
      "/api/podcasts/claims?type=observation",
      "/api/podcasts/claims?type=observation",
      "/api/podcasts/claims?type=observation",
      "/api/podcasts/claims?q=long",
      "/api/podcasts/claims?q=long",
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("all shared connections expose only fixed relative GET operations", () => {
  for (const app of Object.values(APP_DEFINITIONS)) {
    for (const [name, operation] of Object.entries(app.operations)) {
      const path = operation.path({
        id: "safe-id",
        slug: "safe-slug",
        q: "query",
        url: "https://github.com/openai/openai-node",
        start: "2026-08-01",
        end: "2026-08-07",
        limit: 10,
        offset: 0,
      });
      assert.match(path, /^\/(?!\/)/, `${app.id}:${name}`);
      assert.equal(path.includes("Authorization"), false);
      assert.equal(path.includes("cookie"), false);
    }
  }
});

test("Significant Hobbies reads fixed public hobby detail without forwarding credentials", async () => {
  const sourceUrl = "https://live.significanthobbies.com/api/mcp/hobbies/drawing";
  const detail = {
    id: "drawing",
    name: "Drawing",
    roadmap: [{ id: "today", goal: "Practice drawing" }],
    resources: [{ name: "Drawabox", url: "https://drawabox.com" }],
    related: [{ id: "woodworking", name: "Woodworking" }],
  };
  let requests = 0;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("significant-hobbies", async (input, init) => {
    requests++;
    assert.equal(String(input), sourceUrl);
    const headers = new Headers(init?.headers);
    assert.equal(headers.has("authorization"), false);
    assert.equal(headers.has("cookie"), false);
    return Response.json({ item: detail });
  });
  const client = new Client({ name: "public-hobby-detail-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.find((tool) => tool.name === "get_hobby")?.annotations?.readOnlyHint, true);
    const response = await client.callTool({ name: "get_hobby", arguments: { id: "drawing" } });
    const payload = toolResultSchema.parse(response.structuredContent);
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.item, detail);
    assert.deepEqual(payload.provenance, [{ label: "Significant Hobbies", url: sourceUrl }]);

    const invalid = await client.callTool({ name: "get_hobby", arguments: { id: "private/profile" } });
    assert.equal(invalid.isError, true);
    assert.equal(requests, 1);
  } finally {
    await client.close();
    await server.close();
  }
});

test("Significant Hobbies reads only bounded, anonymous public Markdown documents", async () => {
  const origin = "https://live.significanthobbies.com";
  const documents = new Map([
    ["/api/md/experiences/collections", "# Choose by the kind of time you have.\n\n[Low cost](https://significanthobbies.com/experiences/collections/low-cost)\n"],
    ["/api/md/experiences/collections/low-cost", "# Low-cost bucket list ideas\n\nStart with what you already have.\n"],
    ["/api/md/blog/visit-all-50-us-states", "# Keep a state-by-state record\n\n## How to start\n\nKeep drive-throughs separate.\n"],
  ]);
  const requested: string[] = [];
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("significant-hobbies", async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    assert.equal(url.origin, origin);
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "manual");
    assert.equal(headers.get("accept"), "text/markdown");
    assert.equal(headers.has("authorization"), false);
    assert.equal(headers.has("cookie"), false);
    requested.push(url.pathname);
    if (url.pathname.endsWith("/not-markdown")) return new Response("<p>not a public document</p>", {
      headers: { "content-type": "text/html" },
    });
    if (url.pathname.endsWith("/redirect")) return new Response(null, {
      status: 302, headers: { location: "https://unrelated.invalid/private" },
    });
    const markdown = documents.get(url.pathname) ??
      (url.pathname.endsWith("/large") ? "# Large\n" + "a".repeat(96_000)
        : url.pathname.endsWith("/excerpt") ? "# Excerpt\n" + "a".repeat(21_000) : undefined);
    return new Response(markdown ?? "# Unavailable", {
      status: markdown === undefined ? 404 : 200,
      headers: { "content-type": "text/markdown; charset=utf-8" },
    });
  });
  const client = new Client({ name: "live-public-reading-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    const articles = tools.find(({ name }) => name === "get_public_journal_article");
    assert.equal(articles?.annotations?.readOnlyHint, true);
    assert.deepEqual(articles?._meta?.securitySchemes, [{ type: "noauth" }]);
    const calls = [
      ["get_experience_collection", {}, "/api/md/experiences/collections"],
      ["get_experience_collection", { slug: "low-cost" }, "/api/md/experiences/collections/low-cost"],
      ["get_public_journal_article", { slug: "visit-all-50-us-states" }, "/api/md/blog/visit-all-50-us-states"],
    ] as const;
    for (const [name, args, path] of calls) {
      const result = await client.callTool({ name, arguments: args });
      const payload = toolResultSchema.parse(result.structuredContent);
      assert.equal(payload.ok, true);
      assert.equal(payload.truncated, false);
      assert.equal(payload.retrievalMode, "public-markdown");
      assert.deepEqual(payload.item, { markdown: documents.get(path), format: "markdown" });
      assert.deepEqual(payload.provenance, [{ label: "Significant Hobbies", url: origin + path }]);
    }
    for (const [slug, code] of [
      ["missing", "not_found"], ["not-markdown", "invalid_upstream_response"],
      ["redirect", "invalid_upstream_response"], ["large", "invalid_upstream_response"],
    ]) {
      const result = await client.callTool({ name: "get_public_journal_article", arguments: { slug } });
      assert.equal(toolResultSchema.parse(result.structuredContent).error?.code, code);
    }
    const excerpt = toolResultSchema.parse((await client.callTool({
      name: "get_public_journal_article", arguments: { slug: "excerpt" },
    })).structuredContent);
    assert.equal(excerpt.ok, true);
    assert.equal(excerpt.truncated, true);
    assert.equal(String(excerpt.item?.markdown).length, 20_001);
    const invalid = await client.callTool({
      name: "get_experience_collection", arguments: { slug: "../private-journal" },
    });
    assert.equal(invalid.isError, true);
    assert.deepEqual(requested, [
      ...documents.keys(), "/api/md/blog/missing", "/api/md/blog/not-markdown",
      "/api/md/blog/redirect", "/api/md/blog/large", "/api/md/blog/excerpt",
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("Significant Hobbies experience search preserves the public kind filter across pages", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const urls: string[] = [];
  const server = buildServer("significant-hobbies", async (input, init) => {
    const url = new URL(String(input));
    urls.push(url.href);
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    const offset = Number(url.searchParams.get("offset"));
    return Response.json({
      items: [{ slug: offset === 0 ? "stonehenge-england" : "visit-machu-picchu", kind: "destination" }],
      total: 2,
      nextOffset: offset === 0 ? 1 : null,
    });
  });
  const client = new Client({ name: "public-experience-kind-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const name = "search_experiences";
    const args = { kind: "destination", limit: 1 };
    const first = await client.callTool({ name, arguments: args });
    const firstPage = toolResultSchema.parse(first.structuredContent);
    assert.equal(firstPage.ok, true);
    assert.equal(firstPage.nextOffset, 1);
    assert.equal(firstPage.items?.[0]?.kind, "destination");

    const second = await client.callTool({ name, arguments: { ...args, offset: firstPage.nextOffset } });
    const secondPage = toolResultSchema.parse(second.structuredContent);
    assert.equal(secondPage.ok, true);
    assert.equal(secondPage.nextOffset, null);
    assert.equal(secondPage.items?.[0]?.slug, "visit-machu-picchu");

    const invalid = await client.callTool({ name, arguments: { kind: "private" } });
    assert.equal(invalid.isError, true);
    assert.deepEqual(urls, [
      "https://live.significanthobbies.com/api/mcp/experiences?kind=destination&limit=1&offset=0",
      "https://live.significanthobbies.com/api/mcp/experiences?kind=destination&limit=1&offset=1",
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("Starboard repository reads cannot populate the application cache", () => {
  const path = APP_DEFINITIONS.starboard.operations.repository!.path({ id: 123 });
  assert.equal(path, "/api/repos/123?catalogOnly=1");
});

test("Starboard repository search filters unmatched upstream fallbacks locally", () => {
  assert.equal(APP_DEFINITIONS.starboard.tools.search_repositories?.localQuery, true);
  assert.equal(
    APP_DEFINITIONS.starboard.operations.discover!.path({ sort: "stars", reverse: true, limit: 2 }),
    "/api/discover?sort=stars&reverse=true&limit=2",
  );
});

test("Starboard compares exact public catalog records in selection order", async () => {
  const source = (id: number) => `https://starboard.codevetter.com/api/repos/${id}?catalogOnly=1`;
  const reads: number[] = [];
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("starboard", async (input, init) => {
    const url = new URL(String(input));
    const id = Number(url.pathname.split("/").at(-1));
    assert.equal(url.href, source(id));
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    reads.push(id);
    if (id === 404) return new Response(null, { status: 404 });
    return Response.json({ repo: {
      id: id === 303 ? 101 : id,
      full_name: `example/repo-${id}`,
      html_url: "https://example.invalid/untrusted",
      description: id === 101 ? "Public metadata" : null,
      language: id === 101 ? "TypeScript" : null,
      stargazers_count: id === 101 ? 100 : 0,
      archived: id === 202,
      topics: ["catalog"],
      repo_created_at: null,
      repo_updated_at: "2026-11-27T10:35:07Z",
      is_saved: true,
      starred_at: "PRIVATE-STAR-MARKER",
      internal: { authentication: "PRIVATE-NESTED-MARKER" },
    } });
  });
  const client = new Client({ name: "starboard-public-comparison-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const name = "compare_repositories";
    const call = (repository_ids: number[]) => client.callTool({ name, arguments: { repository_ids } });
    const listing = (await client.listTools()).tools.filter((tool) => tool.name === name);
    assert.equal(listing.length, 1);
    assert.equal(listing[0]?.annotations?.readOnlyHint, true);

    const exact = toolResultSchema.parse((await call([202, 101])).structuredContent);
    assert.equal(exact.ok, true);
    assert.equal(exact.item?.comparable, true);
    assert.deepEqual(exact.item?.unavailable, []);
    const repositories = exact.item?.repositories as Array<Record<string, unknown>>;
    assert.deepEqual(repositories.map((repo) => [
      repo.id, repo.full_name, repo.archived, repo.stargazers_count, repo.language, repo.catalog_source,
    ]), [
      [202, "example/repo-202", true, 0, null, source(202)],
      [101, "example/repo-101", false, 100, "TypeScript", source(101)],
    ]);
    assert.equal(repositories[0]?.html_url, "https://github.com/example/repo-202");
    assert.deepEqual(exact.provenance.map((entry) => entry.url), [source(202), source(101)]);
    assert.doesNotMatch(JSON.stringify(exact), /PRIVATE-|is_saved|example\.invalid/u);

    const partial = toolResultSchema.parse((await call([404, 101, 303])).structuredContent);
    assert.equal(partial.item?.comparable, false);
    assert.deepEqual(partial.item?.unavailable, [
      { id: 404, code: "not_found", retryable: false },
      { id: 303, code: "invalid_upstream_response", retryable: false },
    ]);
    assert.deepEqual(partial.provenance.map((entry) => entry.url), [source(101)]);

    const priorReads = reads.length;
    assert.equal((await call([101, 101])).isError, true);
    assert.equal((await call([101, 202, 303, 404, 505])).isError, true);
    assert.equal(reads.length, priorReads);
  } finally {
    await client.close();
    await server.close();
  }
});

test("Starboard searches the public adoption window before paginating matches", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("starboard", async (input, init) => {
    const url = new URL(String(input));
    const confidence = Number(url.searchParams.get("min_confidence"));
    assert.equal(url.href, `https://starboard.codevetter.com/api/tools?scope=discover&min_confidence=${confidence}&min_stars=10000&limit=300`);
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return Response.json({
      scope: confidence === 99 ? "user" : "discover",
      minConfidence: confidence,
      minStars: 10_000,
      disclaimer: "Published evidence fixture.",
      tools: [
        { toolKey: "github-actions", toolName: "GitHub Actions", category: "ci-cd" },
        { toolKey: "react", toolName: "React", category: "framework", accountPrivate: "discard" },
        { toolKey: "react-native", toolName: "React Native", category: "framework" },
        { toolKey: "react-testing", toolName: "React Testing Library", category: "testing" },
      ],
    });
  });
  const client = new Client({ name: "starboard-public-tool-search-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const name = "inspect_tool_adoption";
    const call = async (arguments_: Record<string, unknown>) =>
      toolResultSchema.parse((await client.callTool({ name, arguments: arguments_ })).structuredContent);
    const args = { q: "react", category: "framework", min_confidence: 75, limit: 1 };
    const first = await call(args);
    assert.equal(first.total, 2);
    assert.equal(first.nextOffset, 1);
    assert.deepEqual(first.items, [{ toolKey: "react", toolName: "React", category: "framework" }]);
    assert.deepEqual(first.sourceEvidence?.catalog, {
      scope: "discover", minStars: 10_000, minConfidence: 75, sourceWindow: 300,
      sourceWindowMayBeTruncated: false, disclaimer: "Published evidence fixture.",
    });

    const second = await call({ ...args, offset: 1 });
    assert.equal(second.items?.[0]?.toolKey, "react-native");
    assert.equal(second.nextOffset, null);
    assert.deepEqual((await call({ q: "missing", limit: 1 })).items, []);
    assert.equal((await call({ min_confidence: 99 })).error?.code, "invalid_upstream_response");
  } finally {
    await client.close();
    await server.close();
  }
});

test("Starboard MCP requests catalog-only related repositories and preserves ranking provenance", async () => {
  const sourceUrl = "https://starboard.codevetter.com/api/repos/123/similar?catalogOnly=1&scope=global&limit=3";
  const related = {
    reason: "metadata_fallback",
    similar: [{ id: 456, full_name: "example/related", similarity: null }],
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("starboard", async (input, init) => {
    assert.equal(String(input), sourceUrl);
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return Response.json(related);
  });
  const client = new Client({ name: "related-catalog-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const name = "get_related_repositories";
    const { tools } = await client.listTools();
    assert.equal(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
    const result = await client.callTool({ name, arguments: { id: 123, limit: 3 } });
    const payload = toolResultSchema.parse(result.structuredContent);
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.item, related);
    assert.deepEqual(payload.provenance, [{ label: "Starboard", url: sourceUrl }]);
    assert.equal(APP_DEFINITIONS.starboard.tools[name]!.inputSchema.limit!.safeParse(31).success, false);
  } finally {
    await client.close();
    await server.close();
  }
});

test("Starboard catalog updates preserve public links, catalog dates, and refresh summary", async () => {
  const sourceUrl = "https://starboard.codevetter.com/api/catalog-updates?limit=3";
  const catalogUpdates = {
    changes: [{
      fullName: "openai/openai-node",
      htmlUrl: "https://github.com/openai/openai-node",
      date: "2026-11-29 12:24:09",
    }],
    summary: { changesReturned: 1, minStarsFloor: 5000 },
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("starboard", async (input, init) => {
    assert.equal(String(input), sourceUrl);
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return Response.json(catalogUpdates);
  });
  const client = new Client({ name: "catalog-updates-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name: "list_catalog_updates", arguments: { limit: 3 } });
    const payload = toolResultSchema.parse(result.structuredContent);
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.item, catalogUpdates);
    assert.deepEqual(payload.provenance, [{ label: "Starboard", url: sourceUrl }]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("Starboard tool evidence is bounded to public Discover and strips account fields", async () => {
  const sourceUrl =
    "https://starboard.codevetter.com/api/tools?scope=discover&tool=react&min_stars=10000&min_confidence=75&q=ui&limit=1&offset=1";
  const evidence = {
    scope: "discover",
    minStars: 10_000,
    minConfidence: 75,
    tool: { toolKey: "react", toolName: "React", repoCount: 3, category: "library" },
    repos: [{
      id: 11,
      full_name: "catalog/fixture",
      html_url: "https://github.com/catalog/fixture",
      list_id: "account-list-marker",
      notes: "account-note-marker",
      tool: { toolKey: "react", confidence: 90, sources: ["package.json"], account: "account-marker" },
    }],
    page: { offset: 1, limit: 1, hasMore: true },
    summaryOwner: "account-summary-marker",
  };
  let differentScope = false;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("starboard", async (input, init) => {
    assert.equal(String(input), sourceUrl);
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return Response.json(differentScope ? { ...evidence, scope: "user" } : evidence);
  });
  const client = new Client({ name: "tool-evidence-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const name = "list_repositories_using_tool";
    const args = { tool: "react", min_confidence: 75, q: "ui", limit: 1, offset: 1 };
    const result = await client.callTool({ name, arguments: args });
    const payload = toolResultSchema.parse(result.structuredContent);
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.provenance, [{ label: "Starboard", url: sourceUrl }]);
    assert.deepEqual(payload.item?.page, evidence.page);
    assert.equal(payload.hasMore, true);
    assert.equal(payload.nextOffset, 2);
    assert.deepEqual(payload.item?.repos, [{
      id: 11,
      full_name: "catalog/fixture",
      html_url: "https://github.com/catalog/fixture",
      evidence: { confidence: 90, sources: ["package.json"] },
    }]);
    assert.doesNotMatch(JSON.stringify(result), /account-/);
    assert.equal(APP_DEFINITIONS.starboard.tools[name]!.inputSchema.limit!.safeParse(11).success, false);
    differentScope = true;
    const denied = await client.callTool({ name, arguments: args });
    assert.equal(denied.isError, true);
    assert.doesNotMatch(JSON.stringify(denied), /account-/);
  } finally {
    await client.close();
    await server.close();
  }
});

test("Calorie reads identify legacy journal coverage in results and discovery", () => {
  const app = APP_DEFINITIONS.calorie;
  const sourceUrl = "https://calorie.significanthobbies.com/api/mcp";
  assert.equal(Object.keys(app.tools).length, 4);
  for (const [toolName, tool] of Object.entries(app.tools)) {
    assert.match(tool.description, /legacy Calorie Worker/i);
    const payload = tool.detail ? { date: "2026-11-01" } : { items: [{ id: "fixture-entry" }] };
    const result = normalizeToolResult({ app, toolName, tool, payload, args: {}, sourceUrl });
    assert.deepEqual(result.sourceEvidence, {
      journal: { backend: "legacy-worker-d1", coverage: "legacy-journal" },
    });
    assert.equal(result.retrievalMode, "owner-api");
    assert.deepEqual(tool.detail ? result.item : result.items?.[0], tool.detail ? payload : { id: "fixture-entry" });
  }
});

test("Calorie nutrition history rejects ranges wider than 366 inclusive days", () => {
  const historyPath = APP_DEFINITIONS.calorie.operations.history!.path;
  assert.equal(
    historyPath({ start: "2025-01-01", end: "2026-01-01", timezone: "UTC", limit: 30, offset: 0 }),
    "/api/mcp/history?start=2025-01-01&end=2026-01-01&timezone=UTC&limit=30&offset=0",
  );
  assert.throws(
    () => historyPath({ start: "2025-01-01", end: "2026-01-02", timezone: "UTC" }),
    (error: unknown) => error instanceof ConnectionError && error.code === "invalid_input",
  );
});

test("read client rejects arbitrary origins and non-HTTPS remote bases", async () => {
  assert.throws(
    () =>
      new ReadClient(
        { unsafe: { path: () => "/ok" } },
        { baseUrl: "http://example.com" },
      ),
    ConnectionError,
  );

  const client = new ReadClient(
    { unsafe: { path: () => "//evil.example/data" } },
    { baseUrl: "https://example.com" },
  );
  await assert.rejects(() => client.call("unsafe", {}), /invalid fixed path/i);
});

test("public reads identify the gateway without sending credentials", async () => {
  const client = new ReadClient(
    { detail: { path: () => "/api/repos/123?catalogOnly=1" } },
    {
      baseUrl: "https://starboard.codevetter.com",
      fetchImpl: async (_input, init) => {
        const headers = new Headers(init?.headers);
        assert.equal(init?.method, "GET");
        assert.equal(headers.get("authorization"), null);
        const userAgent = headers.get("user-agent") ?? "";
        if (!userAgent) return new Response("Automated clients are not permitted", { status: 403 });
        assert.equal(userAgent, "Fleet-ChatGPT-Connections/1.0 (+https://github.com/sass-maker/saas-maker/tree/main/apps/mcp)");
        return Response.json({ repo: { id: 123 } });
      },
    },
  );
  assert.deepEqual(await client.call("detail", {}), { repo: { id: 123 } });
});

test("read client uses GET, applies bounded retry, and never exposes its token", async () => {
  const calls: Array<{ method: string | undefined; authorization: string | null; redirect: RequestRedirect | undefined }> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    calls.push({
      method: init?.method,
      authorization: new Headers(init?.headers).get("authorization"),
      redirect: init?.redirect,
    });
    if (calls.length === 1) return Response.json({ error: "temporary" }, { status: 503 });
    return Response.json({ items: [{ id: "one", title: "Safe" }] });
  };
  const client = new ReadClient(
    { list: { auth: true, path: () => "/api/items" } },
    {
      baseUrl: "https://example.com",
      token: "calorie_read_example-token",
      tokenPrefix: "calorie_read_",
      fetchImpl,
    },
  );

  const payload = await client.call("list", {});
  assert.deepEqual(payload, { items: [{ id: "one", title: "Safe" }] });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => call.method), ["GET", "GET"]);
  assert.equal(calls.every((call) => call.redirect === "manual"), true);
  assert.equal(calls.every((call) => call.authorization === "Bearer calorie_read_example-token"), true);
  assert.equal(JSON.stringify(payload).includes("calorie_read_example-token"), false);
});

test("read client stops an unbounded chunked response before buffering it", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(600_000));
    },
    cancel() {
      cancelled = true;
    },
  });
  const client = new ReadClient(
    { list: { path: () => "/api/items" } },
    {
      baseUrl: "https://example.com",
      fetchImpl: async () => new Response(stream),
    },
  );

  await assert.rejects(() => client.call("list", {}), /exceeded the read bound/i);
  assert.equal(cancelled, true);
});

test("retryable local failures use only an approved static fallback", async () => {
  const urls: string[] = [];
  const client = new ReadClient(
    {
      hot: {
        path: () => "/hot",
        fallback: {
          baseUrl: "https://papers.example",
          path: () => "/data/hot.json",
          mode: "public-static-fallback",
        },
      },
    },
    {
      baseUrl: "http://127.0.0.1:8000",
      fetchImpl: async (input) => {
        const url = String(input);
        urls.push(url);
        return url.startsWith("http://127.0.0.1")
          ? Response.json({ error: "offline" }, { status: 503 })
          : Response.json([{ id: "fallback-paper" }], {
              headers: { "Last-Modified": "Mon, 10 Aug 2026 12:00:00 GMT" },
            });
      },
    },
  );
  const response = await client.callWithMetadata("hot", {});
  assert.deepEqual(response.payload, [{ id: "fallback-paper" }]);
  assert.equal(response.retrievalMode, "public-static-fallback");
  assert.equal(response.sourceUrl, "https://papers.example/data/hot.json");
  assert.equal(response.freshness, "Mon, 10 Aug 2026 12:00:00 GMT");
  assert.deepEqual(urls, [
    "http://127.0.0.1:8000/hot",
    "http://127.0.0.1:8000/hot",
    "https://papers.example/data/hot.json",
  ]);
});

test("sanitizer removes credential-shaped fields and bounds nested values", () => {
  const result = sanitize({
    title: "Visible",
    authorization: "Bearer secret",
    nested: { apiKey: "secret", note: "safe" },
  });
  assert.deepEqual(result, { title: "Visible", nested: { note: "safe" } });
  assert.equal(sanitizationTruncated({ items: Array.from({ length: 51 }, () => 1) }), true);
  assert.equal(sanitizationTruncated({ title: "Visible", authorization: "removed" }), false);
});

test("normalization returns bounded pages and stable continuation state", () => {
  const app = APP_DEFINITIONS.starboard;
  const tool = app.tools.search_repositories!;
  const result = normalizeToolResult({
    app,
    toolName: "search_repositories",
    tool,
    payload: { repos: [{ id: 1 }, { id: 2 }, { id: 3 }] },
    args: { limit: 2, offset: 0 },
    sourceUrl: "https://starboard.codevetter.com/api/discover?limit=2",
  });
  assert.equal(result.items?.length, 2);
  assert.equal(result.total, 3);
  assert.equal(result.nextOffset, 2);
  assert.equal(result.hasMore, true);
  assert.equal(result.truncated, true);
});

test("normalization respects app-owned nested pagination without slicing twice", () => {
  const app = APP_DEFINITIONS.setline;
  const tool = app.tools.list_workout_history!;
  const result = normalizeToolResult({
    app,
    toolName: "list_workout_history",
    tool,
    payload: { items: [{ id: "page-two" }], page: { limit: 1, offset: 1, total: 3 } },
    args: { limit: 1, offset: 1 },
    sourceUrl: "https://setline.significanthobbies.com/api/mcp/history?limit=1&offset=1",
  });
  assert.equal(result.items?.[0]?.id, "page-two");
  assert.equal(result.total, 3);
  assert.equal(result.nextOffset, 2);
  assert.equal(result.truncated, true);
});

test("normalization preserves continuation when an upstream page omits an exact total", () => {
  const app = APP_DEFINITIONS["research-papers"];
  const tool = app.tools.search_research_papers!;
  const result = normalizeToolResult({
    app,
    toolName: "search_research_papers",
    tool,
    payload: {
      results: [{ paper_id: "arxiv:one" }],
      count: 1,
      page: { limit: 1, offset: 2, nextOffset: 3 },
    },
    args: { q: "agent", limit: 1, offset: 2 },
    sourceUrl: "http://127.0.0.1:8000/search?q=agent&limit=1&offset=2",
  });
  assert.equal(result.items?.[0]?.paper_id, "arxiv:one");
  assert.equal(result.total, undefined);
  assert.equal(result.nextOffset, 3);
  assert.equal(result.hasMore, true);
});

test("Research Papers static fallback preserves source filtering and local pagination", () => {
  const app = APP_DEFINITIONS["research-papers"];
  const tool = app.tools.list_hot_papers!;
  const result = normalizeToolResult({
    app,
    toolName: "list_hot_papers",
    tool,
    payload: [
      { paper_id: "arxiv:one", source: "arxiv" },
      { paper_id: "openreview:two", source: "openreview" },
      { paper_id: "arxiv:three", source: "arxiv" },
    ],
    args: { source: "arxiv", limit: 1, offset: 1 },
    sourceUrl: "https://papers.highsignal.app/data/hot.json",
    retrievalMode: "public-static-fallback",
  });
  assert.equal(result.items?.[0]?.paper_id, "arxiv:three");
  assert.equal(result.total, 2);
  assert.equal(result.nextOffset, null);
  assert.equal(result.retrievalMode, "public-static-fallback");
});

test("tool schemas cannot accept arbitrary transport instructions", () => {
  const forbiddenInputs = new Set(["method", "headers", "body", "sql", "path", "origin"]);
  const forbiddenRoutes = /\/(?:rag|admin|ingest|enrich|sync|delete|write|refresh)(?:\/|\?|$)/i;
  for (const app of Object.values(APP_DEFINITIONS)) {
    for (const tool of Object.values(app.tools)) {
      for (const input of Object.keys(tool.inputSchema)) {
        assert.equal(forbiddenInputs.has(input), false, `${app.id}:${tool.operation}:${input}`);
      }
    }
    for (const operation of Object.values(app.operations)) {
      const path = operation.path({
        id: "safe",
        slug: "safe",
        start: "2026-08-01",
        end: "2026-08-07",
        limit: 10,
        offset: 0,
      });
      assert.doesNotMatch(path, forbiddenRoutes, `${app.id}:${path}`);
    }
  }
});

test("detail selection uses an exact configured identifier", () => {
  const app = APP_DEFINITIONS["research-papers"];
  const tool = app.tools.get_reading_path!;
  const result = normalizeToolResult({
    app,
    toolName: "get_reading_path",
    tool,
    payload: { items: [{ slug: "right", title: "Exact" }, { slug: "right-now" }] },
    args: { slug: "right" },
    sourceUrl: "https://papers.highsignal.app/paths.json",
  });
  assert.equal(result.item?.title, "Exact");
  assert.throws(
    () =>
      normalizeToolResult({
        app,
        toolName: "get_reading_path",
        tool,
        payload: { items: [{ slug: "right-now" }] },
        args: { slug: "right" },
        sourceUrl: "https://papers.highsignal.app/paths.json",
      }),
    /not found/i,
  );
});

test("operation routes stay on their verified surfaces", () => {
  const daily = APP_DEFINITIONS["high-signal"].operations.daily!;
  const evidence = APP_DEFINITIONS["high-signal"].operations.evidence!;
  assert.equal(daily.baseUrl, "https://api.highsignal.app");
  assert.equal(evidence.baseUrl, "https://api.highsignal.app");
  assert.equal(
    daily.path({ date: "2026-08-24" }),
    "/data/daily?date=2026-08-24",
  );
  assert.equal(evidence.path({ slug: "daily-signal" }), "/signals/daily-signal/evidence");
  const entity = APP_DEFINITIONS["high-signal"].operations.entity!;
  assert.equal(entity.baseUrl, "https://api.highsignal.app");
  assert.equal(entity.path({ entity_id: "OPENAI" }), "/entities/OPENAI");
  assert.equal(entity.path({ entity_id: "ACME/CLASS-A" }), "/entities/ACME%2FCLASS-A");
  assert.equal(APP_DEFINITIONS["swe-interview-prep"].operations.curriculum!.path({}), "/curriculum/catalog.json");
  assert.equal(APP_DEFINITIONS["swe-interview-prep"].operations.daily!.path({}), "/api/mcp/daily");
  assert.equal(APP_DEFINITIONS["swe-interview-prep"].operations.daily!.auth, true);
  assert.equal(APP_DEFINITIONS["swe-interview-prep"].operations.progress!.path({}), "/api/mcp/progress");
  assert.equal(APP_DEFINITIONS["swe-interview-prep"].operations.progress!.auth, true);
  assert.equal(APP_DEFINITIONS["swe-interview-prep"].operations.verification!.path({}), "/api/mcp/verification");
  assert.equal(APP_DEFINITIONS["swe-interview-prep"].operations.verification!.auth, true);
  assert.equal(APP_DEFINITIONS["saas-maker"].operations.catalog!.path({}), "/mcp-catalog.json");
  const normalizedDomain = APP_DEFINITIONS.drank.tools.get_domain_rating!.inputSchema.domain!.parse("https://Example.com/path");
  assert.equal(APP_DEFINITIONS.drank.operations.rating!.path({ domain: normalizedDomain }), "/api/dr?target=example.com");
  assert.throws(() => APP_DEFINITIONS.drank.tools.get_domain_rating!.inputSchema.domain!.parse("127.0.0.1"));
  assert.throws(() => APP_DEFINITIONS.drank.tools.get_domain_rating!.inputSchema.domain!.parse("http://example.com"));
  assert.throws(() => APP_DEFINITIONS.drank.tools.get_domain_rating!.inputSchema.domain!.parse("[::1]"));
});

test("SaaS Maker public funding and Launchdesk tools use exact bounded routes and validated identifiers", () => {
  const app = APP_DEFINITIONS["saas-maker"];
  assert.equal(app.operations.funding!.path({}), "/funding.json");
  assert.equal(app.operations.fundingProgram!.path({ slug: "solo-founder-program" }), "/funding/solo-founder-program.json");
  assert.equal(app.operations.launchdeskDestination!.path({ domain: "10words.io" }), "/launchdesk/10words.io.json");
  assert.equal(app.operations.launchdeskCatalog!.path({}), "/launchdesk/catalog.json");
  assert.deepEqual(Object.keys(app.tools), [
    "search_public_funding_programs", "get_public_funding_program", "get_public_launchdesk_destination",
    "search_public_launchdesk_destinations",
    "search_public_products", "get_public_product", "list_public_surfaces", "list_public_learnings",
  ]);
  assert.equal(app.tools.search_public_funding_programs!.inputSchema.q!.safeParse("").success, false);
  assert.equal(app.tools.search_public_funding_programs!.inputSchema.limit!.safeParse(11).success, false);
  assert.equal(app.tools.get_public_funding_program!.inputSchema.slug!.safeParse("../private").success, false);
  const domain = app.tools.get_public_launchdesk_destination!.inputSchema.domain!;
  assert.equal(domain.parse("10WORDS.IO"), "10words.io");
  for (const invalid of ["https://example.com/path", "example.com:443", "127.0.0.1", "localhost"]) {
    assert.equal(domain.safeParse(invalid).success, false, invalid);
  }
});

test("hosted TechData compares exact public workbench records through its owning API", async () => {
  const records = [{ collection: "/food/products/", id: "example" }, { collection: "/papers/cited/", id: "10.1/a+b" }];
  const data = {
    comparable: true,
    unavailable: [],
    groups: [
      { collection: "/food/products/", records: [{
        id: "example", nutrition: { basis: "per 100 g", sugarGrams: 0 },
        provenance: [{ label: "Source", url: "https://food.example/records/example" }],
      }] },
    ],
  };
  let calls = 0;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("techdata", async (input, init) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, "https://data.highsignal.app/api/compare");
    assert.deepEqual(JSON.parse(url.searchParams.get("records")!), records);
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return Response.json({ data });
  });
  const client = new Client({ name: "techdata-comparison-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const name = "compare_techdata_records";
    const result = await client.callTool({ name, arguments: { records } });
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    assert.deepEqual(toolResultSchema.parse(result.structuredContent).item, data);
    const repeated = await client.callTool({ name, arguments: { records: [records[0], records[0]] } });
    assert.equal(repeated.isError, true);
    assert.equal(calls, 1);
  } finally {
    await client.close();
    await server.close();
  }
});

test("hosted TechData prepares the same canonical layout links as the offline client", async () => {
  let upstreamRequests = 0;
  const server = buildServer("techdata", async () => {
    upstreamRequests++;
    throw new Error("A view link should not require a network request.");
  });
  const client = new Client({ name: "techdata-layout-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const name = "prepare_techdata_view_layout";
  try {
    const tools = (await client.listTools()).tools;
    const tool = tools.find((entry) => entry.name === name);
    assert.equal(tools.filter((entry) => entry.name === name).length, 1);
    assert.equal(tool?.annotations?.readOnlyHint, true);
    assert.equal(tool?.annotations?.openWorldHint, false);
    assert.equal(tool?.inputSchema.additionalProperties, false);
    assert.deepEqual(tool?._meta?.securitySchemes, [{ type: "noauth" }]);
    const call = (args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const layout = await call({
      baseUrl: "/nomad?view=cards&q=Lisbon&profile=nomad",
      layout: "table",
      columns: ["name", "country", "internet_mbps"],
    });
    assert.equal(layout.isError, undefined, JSON.stringify(layout.content));
    const result = toolResultSchema.parse(layout.structuredContent);
    const url =
      "https://data.highsignal.app/nomad/?columns=name%2Ccountry%2Cinternet_mbps&profile=nomad&q=Lisbon&view=table";
    assert.equal(result.retrievalMode, "view-link");
    assert.deepEqual(result.item, {
      url, collection: "/nomad/", layout: "table",
      availableLayouts: ["auto", "cards", "table"],
      requestedColumns: ["name", "country", "internet_mbps"],
    });
    assert.deepEqual(result.provenance, [{ label: "TechData Workbench", url: "https://data.highsignal.app/nomad/" }]);
    assert.deepEqual(toolResultSchema.parse((await call({ baseUrl: url })).structuredContent).item, result.item);
    const defaults = await call({ baseUrl: url, layout: "auto", columns: null });
    assert.equal(
      toolResultSchema.parse(defaults.structuredContent).item?.url,
      "https://data.highsignal.app/nomad/?profile=nomad&q=Lisbon",
    );
    for (const args of [
      { baseUrl: "https://example.test/nomad/" },
      { baseUrl: "//example.test/nomad/" },
      { baseUrl: "https://user@data.highsignal.app/nomad/" },
      { baseUrl: "/api/nomad/places" },
      { baseUrl: "/ph/", layout: "cards" },
      { baseUrl: "/food/recipes/", columns: ["title"] },
      { baseUrl: "/nomad/", columns: ["name", "name"] },
      { baseUrl: "/nomad/", invented: "option" },
      { baseUrl: `/nomad/?q=${"x".repeat(16_300)}`, columns: ["a".repeat(80)] },
    ]) {
      const rejected = await call(args);
      assert.equal(rejected.isError, true, JSON.stringify(args).slice(0, 200));
    }
    assert.equal(upstreamRequests, 0);
  } finally {
    await client.close();
    await server.close();
  }
});

test("SaaS Maker product search filters and paginates published P0 projects", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("saas-maker", async (input, init) => {
    assert.equal(String(input), "https://sassmaker.com/mcp-catalog.json");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return Response.json({ products: [
      { id: "codevetter", name: "CodeVetter", priority: "P0" },
      { id: "site-health", name: "Site Health", priority: "P1" },
      { id: "posttrainllm", name: "PostTrainLLM", priority: "P0" },
    ] });
  });
  const client = new Client({ name: "saas-maker-priority-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const call = async (offset: number) => {
      const result = await client.callTool({
        name: "search_public_products", arguments: { priority: "P0", limit: 1, offset },
      });
      assert.equal(result.isError, undefined, JSON.stringify(result.content));
      return toolResultSchema.parse(result.structuredContent);
    };
    const first = await call(0);
    assert.equal(first.total, 2);
    assert.equal(first.nextOffset, 1);
    assert.equal(first.items?.[0]?.id, "codevetter");
    const second = await call(1);
    assert.equal(second.items?.[0]?.id, "posttrainllm");
    assert.equal(second.nextOffset, null);
  } finally {
    await client.close();
    await server.close();
  }
});

test("Launchdesk search combines the public filters and paginates without treating unknown rating as zero", async () => {
  const makeRow = (name: string, dr: number | null, overrides: Record<string, unknown> = {}) => {
    const domain = `${name.toLowerCase()}.example`;
    return {
      name, domain, dr, category: "Directory", type: null, pricing: "free", link: "follow",
      retrieved: "2026-11-13", measured: null, sourceUrl: null, hasSubmissionRoute: true,
      hasPlaybook: true, canonicalUrl: `https://sassmaker.com/launchdesk/${domain}`,
      ...overrides,
    };
  };
  const snapshot = {
    freshness: "2026-09-25",
    destinations: [
      makeRow("Unreported", null),
      makeRow("Alpha", 62),
      makeRow("Beta", 79),
      makeRow("NoFollow", 90, { link: "nofollow" }),
      makeRow("Catalog", 91, { hasPlaybook: false }),
      makeRow("Paid", 92, { pricing: "paid" }),
      makeRow("NoRoute", 93, { hasSubmissionRoute: false }),
    ],
  };
  const sourceUrl = "https://sassmaker.com/launchdesk/catalog.json";
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("saas-maker", async (input, init) => {
    assert.equal(String(input), sourceUrl);
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return Response.json(snapshot);
  });
  const client = new Client({ name: "launchdesk-public-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const name = "search_public_launchdesk_destinations";
    const args = {
      category: "Directory", link: "follow", pricing: "free", minimum_dr: 60,
      submission_route_only: true, playbook: "has_playbook", limit: 1,
    };
    const search = async (arguments_: Record<string, unknown>) =>
      toolResultSchema.parse((await client.callTool({ name, arguments: arguments_ })).structuredContent);

    const first = await search(args);
    assert.equal(first.total, 2);
    assert.equal(first.nextOffset, 1);
    assert.equal(first.items?.[0]?.name, "Beta");
    assert.equal(first.freshness, snapshot.freshness);
    assert.deepEqual(first.provenance, [{ label: "SaaS Maker", url: sourceUrl }]);
    const second = await search({ ...args, offset: 1 });
    assert.equal(second.items?.[0]?.name, "Alpha");
    assert.equal(second.nextOffset, null);

    const ascending = await search({ ...args, minimum_dr: 0, sort_direction: "asc", limit: 10 });
    assert.deepEqual(ascending.items?.map((row) => row.dr), [62, 79, null]);
    const byName = await search({ q: "beta.example", limit: 10 });
    assert.equal(byName.total, 1);
    assert.equal(byName.items?.[0]?.domain, "beta.example");
  } finally {
    await client.close();
    await server.close();
  }
});

test("SaaS Maker funding search labels imported fields, preserves uncertainty, and pages filtered matches", async () => {
  const schema = {
    "Aa1": { name: "Organization", type: "text" },
    "Bb2": { name: "Priority", type: "select" },
    "Cc3": { name: "Fit for Current Stage", type: "select" },
    "Dd4": { name: "Evidence Quality", type: "select" },
    "Ee5": { name: "External Status", type: "select" },
  };
  const programs = [
    { id: "program-1", slug: "solo-founder-program", name: "Solo Founder Program", fields: {
      Aa1: "Solo Founder Program", Bb2: "P1", Cc3: "Unknown", Dd4: "Partial", Ee5: "N/A",
    } },
    { id: "program-2", slug: "solo-lab", name: "Solo Lab", fields: {
      Aa1: "Solo Lab", Bb2: "P2", Cc3: "Not assessed", Dd4: "Verified", Ee5: "Unknown",
    } },
    { id: "program-3", slug: "venture-fund", name: "Venture Fund", fields: {
      Aa1: "Venture Fund", Bb2: "P3", Cc3: "Unknown", Dd4: "Partial", Ee5: "Open",
    } },
  ];
  const snapshot = {
    collection: "01 — Master Opportunity Directory",
    source: "Funding & Accelerators workspace (imported from Notion)",
    exportedAt: "2026-09-26T12:08:37.450Z",
    workspaceRebuilt: "2026-08-02",
    count: 307,
    schema,
    programs,
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.equal(String(input), "https://sassmaker.com/funding.json");
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return Response.json(snapshot);
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("saas-maker", fetchImpl);
  const client = new Client({ name: "saas-maker-funding-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const first = toolResultSchema.parse((await client.callTool({
      name: "search_public_funding_programs", arguments: { q: "solo", limit: 1, offset: 0 },
    })).structuredContent);
    assert.equal(first.ok, true);
    assert.equal(first.total, 2);
    assert.equal(first.freshness, snapshot.exportedAt);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextOffset, 1);
    assert.deepEqual(first.items?.[0], {
      id: "program-1", slug: "solo-founder-program", name: "Solo Founder Program",
      fields: {
        Organization: "Solo Founder Program", Priority: "P1", "Fit for Current Stage": "Unknown",
        "Evidence Quality": "Partial", "External Status": "N/A",
      },
    });
    assert.deepEqual(first.sourceEvidence, { snapshot: {
      source: snapshot.source,
      exportedAt: snapshot.exportedAt,
      collection: snapshot.collection,
      count: snapshot.count,
      workspaceRebuilt: snapshot.workspaceRebuilt,
    } });

    const second = toolResultSchema.parse((await client.callTool({
      name: "search_public_funding_programs", arguments: { q: "solo", limit: 1, offset: 1 },
    })).structuredContent);
    assert.equal(second.total, 2);
    assert.equal(second.items?.[0]?.slug, "solo-lab");
    assert.equal(second.hasMore, false);
    assert.equal(second.nextOffset, null);
  } finally {
    await client.close();
    await server.close();
  }
});

test("SaaS Maker funding and Launchdesk detail use separate exact public records", async () => {
  const funding = {
    slug: "solo-founder-program",
    name: "Solo Founder Program",
    fields: { "Official URL": "https://program.example", "Fit for Current Stage": "Unknown" },
    html: "/funding/solo-founder-program",
  };
  const launchdesk = {
    domain: "10words.io",
    name: "10 Words",
    grade: "researched",
    retrieved: "2026-09-25",
    sources: [{ url: "https://10words.io/submit", title: "Submission information" }],
    zeroCostRoute: "conditional",
    conditions: ["Requires an account"],
    unknowns: ["Current review timing is not confirmed."],
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    const url = new URL(String(input));
    assert.equal(url.origin, "https://sassmaker.com");
    if (url.pathname === "/funding/solo-founder-program.json") {
      return Response.json(funding, { headers: { "last-modified": "Sat, 26 Sep 2026 12:08:37 GMT" } });
    }
    if (url.pathname === "/launchdesk/10words.io.json") return Response.json(launchdesk);
    throw new Error(`Unexpected public SaaS Maker path: ${url.pathname}`);
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("saas-maker", fetchImpl);
  const client = new Client({ name: "saas-maker-public-detail-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const fundingResult = toolResultSchema.parse((await client.callTool({
      name: "get_public_funding_program", arguments: { slug: "solo-founder-program" },
    })).structuredContent);
    assert.deepEqual(fundingResult.item, funding);
    assert.equal(fundingResult.provenance[0]?.url, "https://sassmaker.com/funding/solo-founder-program.json");
    assert.equal(fundingResult.freshness, "Sat, 26 Sep 2026 12:08:37 GMT");

    const launchdeskResult = toolResultSchema.parse((await client.callTool({
      name: "get_public_launchdesk_destination", arguments: { domain: "10WORDS.IO" },
    })).structuredContent);
    assert.deepEqual(launchdeskResult.item, launchdesk);
    assert.equal(launchdeskResult.provenance[0]?.url, "https://sassmaker.com/launchdesk/10words.io.json");
  } finally {
    await client.close();
    await server.close();
  }
});

test("High Signal preserves installed tool names and exposes source browsing", () => {
  const app = APP_DEFINITIONS["high-signal"];
  assert.deepEqual(Object.keys(app.tools), [
    "get_daily_brief",
    "list_public_brief_dates",
    "browse_daily_brief_section", "list_news", "get_news", "search_signals", "get_signal",
    "get_track_record", "get_source_accuracy", "get_label_hit_rates", "get_hit_rate_ledger", "get_daily_signals", "get_signal_evidence", "get_entity",
    "get_source_coverage", "browse_source",
  ]);
  const input = app.tools.get_entity!.inputSchema.entity_id!;
  assert.equal(input.parse(" OPENAI "), "OPENAI");
  assert.throws(() => input.parse(""));
  assert.throws(() => input.parse("x".repeat(161)));
  assert.throws(() => app.tools.browse_source!.inputSchema.source_id!.parse("../admin"));
  assert.throws(() => app.tools.browse_source!.inputSchema.source_id!.parse(".."));
});

test("High Signal reads the exact public label backtest with counts, zero rates, and null lift", async () => {
  const ledger = {
    generatedAt: "2026-12-03T10:46:53.115260+00:00",
    backtestDays: 14,
    labels: {
      breakout: { n: 7, hits: 0, rate: 0, lift: 0 },
      divergence: { n: 36, hits: 1, rate: 0.0278, lift: null },
    },
    unlabeled: { n: 29, hits: 1, rate: 0.0345 },
    baseline: { n: 72, hits: 2, rate: 0.0278 },
  };
  let payload: unknown = { ...ledger, unexpected: "not part of the public ledger" };
  const url = "https://api.highsignal.app/track-record/labels";
  const server = buildServer("high-signal", async (input, init) => {
    assert.equal(String(input), url);
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return Response.json(payload);
  });
  const client = new Client({ name: "high-signal-label-backtest", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const call = () => client.callTool({ name: "get_label_hit_rates", arguments: {} });
    const response = await call();
    assert.notEqual(response.isError, true);
    const result = toolResultSchema.parse(response.structuredContent);
    assert.deepEqual(result.item, ledger);
    assert.equal(result.provenance[0]?.url, url);
    assert.equal(result.truncated, false);

    payload = { ...ledger, labels: { divergence: ledger.labels.divergence } };
    const malformed = await call();
    assert.equal(malformed.isError, true);
    assert.equal(toolResultSchema.parse(malformed.structuredContent).error?.code, "invalid_upstream_response");
  } finally {
    await client.close();
    await server.close();
  }
});

test("High Signal returns full ledger file links and exact bounded pages from the public export", async () => {
  const generatedAt = "2026-12-04T12:00:00.000Z";
  const first = { signalType: "market", cohort: "live", hit: 0, miss: 0, push: 1, pending: 2, total: 3, hitRate: null };
  const second = { ...first, signalType: "hardware", miss: 1, hitRate: 0, total: 4 };
  const replay = { ...first, cohort: "backfill", hit: 1, hitRate: 1, total: 4 };
  const rows = [{ ...first, extra: "exclude non-ledger fields" }, second, replay];
  const url = "https://highsignal.app/data/hit-rate.json";
  let dataset = "high-signal-hit-rate-ledger";
  const server = buildServer("high-signal", async (input, init) => {
    assert.equal(String(input), url);
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return Response.json({ dataset, license: "CC-BY-4.0", generatedAt, rows });
  });
  const client = new Client({ name: "high-signal-hit-rate-ledger", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const read = async (args: Record<string, unknown>) => toolResultSchema.parse(
      (await client.callTool({ name: "get_hit_rate_ledger", arguments: args })).structuredContent,
    );
    const page = await read({ cohort: "live", limit: 1 });
    assert.deepEqual(page.items, [first]);
    assert.equal(page.nextOffset, 1);
    assert.equal(page.total, 2);
    assert.deepEqual(page.sourceEvidence?.hitRateLedger, {
      dataset, license: "CC-BY-4.0", generatedAt, totalRows: 3,
      downloads: { json: url, csv: "https://highsignal.app/data/hit-rate.csv" },
    });
    const next = await read({ cohort: "live", limit: 1, offset: page.nextOffset });
    assert.deepEqual(next.items, [second]);
    assert.equal(next.nextOffset, null);
    assert.deepEqual((await read({ cohort: "backfill" })).items, [replay]);
    assert.deepEqual((await read({})).items, [first, second, replay]);
    dataset = "unexpected";
    assert.equal((await read({})).error?.code, "invalid_upstream_response");
  } finally {
    await client.close();
    await server.close();
  }
});

test("High Signal source coverage and event browsing retain source-backed pagination", async () => {
  const sources = [{ id: "hackernews", runStatus: "healthy" }, { id: "edgar", runStatus: "stale" }];
  const events = [{ id: "event-one", url: "https://example.com/one" }, { id: "event-two", url: "https://example.com/two" }];
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.highsignal.app");
    if (url.pathname === "/data/sources") {
      assert.equal(url.search, "?samples=0");
      return Response.json({ sources, total: 47 });
    }
    assert.equal(url.pathname, "/data/sources/hackernews");
    assert.equal(url.searchParams.get("date"), "2026-11-30");
    assert.equal(url.searchParams.get("limit"), "1");
    if (url.searchParams.get("cursor") === "older-page") {
      return Response.json({ events: [events[1]], nextCursor: null, hasMore: false });
    }
    return Response.json({ events: [events[0]], nextCursor: "older-page", hasMore: true });
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("high-signal", fetchImpl);
  const client = new Client({ name: "source-browse-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args });
      assert.notEqual(response.isError, true);
      return toolResultSchema.parse(response.structuredContent);
    };
    const firstSource = await call("get_source_coverage", { limit: 1 });
    assert.deepEqual(firstSource.items, [sources[0]]);
    assert.equal(firstSource.total, sources.length);
    assert.equal(firstSource.nextOffset, 1);
    const secondSource = await call("get_source_coverage", { limit: 1, offset: firstSource.nextOffset });
    assert.deepEqual(secondSource.items, [sources[1]]);
    assert.equal(secondSource.nextOffset, null);
    const args = { source_id: "hackernews", date: "2026-11-30", limit: 1 };
    const firstEvent = await call("browse_source", args);
    assert.equal(firstEvent.nextCursor, "older-page");
    assert.deepEqual(firstEvent.items, [events[0]]);
    const olderEvents = await call("browse_source", { ...args, cursor: firstEvent.nextCursor });
    assert.equal(olderEvents.nextCursor, null);
    assert.deepEqual(olderEvents.items, [events[1]]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("High Signal get_entity calls the exact public entity route and preserves detail", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const entityDetail = {
    entity: { id: "OPENAI", name: "OpenAI", kind: "company" },
    marketQuotes: [{ symbol: "OPENAI", price: 42, source: "example" }],
    relationships: [{ from: "OPENAI", to: "MSFT", kind: "partner" }],
    signals: [{ slug: "openai-example-signal" }],
  };
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.highsignal.app");
    assert.equal(url.pathname, "/entities/OPENAI");
    return Response.json(entityDetail);
  };
  const server = buildServer("high-signal", fetchImpl);
  const client = new Client({ name: "high-signal-entity-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const response = await client.callTool({
      name: "get_entity",
      arguments: { entity_id: "OPENAI" },
    });
    const result = toolResultSchema.parse(response.structuredContent);
    assert.equal(result.ok, true);
    assert.deepEqual(result.item, entityDetail);
    assert.deepEqual(result.provenance, [
      { label: "High Signal", url: "https://api.highsignal.app/entities/OPENAI" },
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("High Signal forwards news filters and preserves archive cursors through MCP", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const record = {
    id: "story-001",
    available: true,
    storyKey: "https://alpha.test/article",
    retainedText: "Original retained document text",
    sourceReferences: [{ role: "source", url: "https://alpha.test/article" }],
    publishedAt: 1735776000, ingestedAt: 1735862400, documentFetchedAt: 1735862420,
    documentHash: "body-v2",
  };
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "api.highsignal.app");
    if (url.pathname === "/data/news") {
      const { cursor, ...filters } = Object.fromEntries(url.searchParams);
      assert.deepEqual(filters, {
        since: "2025-01-02", until: "2025-01-03T05:30:00+05:30",
        source: "news:alpha", query: "Acme 10%", limit: "1",
      });
      if (cursor === "invalid") return Response.json({ error: "invalid_cursor" }, { status: 400 });
      if (!cursor) return Response.json({ items: [], hasMore: true, nextCursor: "continue-page" });
      assert.equal(cursor, "continue-page");
      return Response.json({
        items: [{ id: record.id, storyKey: record.storyKey }], hasMore: false, nextCursor: null,
      });
    }
    if (url.pathname === "/data/records/story-001") return Response.json(record);
    if (url.pathname === "/data/records/unavailable") return Response.json({ available: false });
    return Response.json({ error: "not_found" }, { status: 404 });
  };
  const server = buildServer("high-signal", fetchImpl);
  const client = new Client({ name: "news-connector-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args });
      return toolResultSchema.parse(response.structuredContent);
    };
    const filters = {
      since: "2025-01-02", until: "2025-01-03T05:30:00+05:30",
      source: "news:alpha", query: "Acme 10%", limit: 1,
    };
    const first = await call("list_news", filters);
    assert.deepEqual(first.items, []);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextCursor, "continue-page");
    assert.equal(first.nextOffset, undefined);
    const second = await call("list_news", { ...filters, cursor: first.nextCursor });
    assert.equal(second.hasMore, false);
    assert.equal(second.nextCursor, null);
    assert.deepEqual(second.items, [{ id: record.id, storyKey: record.storyKey }]);
    assert.deepEqual((await call("get_news", { id: second.items?.[0]?.id })).item, record);
    assert.equal((await call("get_news", { id: "unavailable" })).error?.code, "upstream_unavailable");
    assert.equal((await call("get_news", { id: "missing" })).error?.code, "not_found");
    assert.equal((await call("list_news", { ...filters, cursor: "invalid" })).error?.code, "invalid_input");
  } finally {
    await client.close();
    await server.close();
  }
});

test("High Signal daily tool normalizes one API-owned daily dump", () => {
  const app = APP_DEFINITIONS["high-signal"];
  const tool = app.tools.get_daily_signals!;
  const result = normalizeToolResult({
    app,
    toolName: "get_daily_signals",
    tool,
    payload: {
      schemaVersion: "1",
      date: "2026-08-24",
      signals: [
        { slug: "one", confidence: "high" },
        { slug: "two", confidence: "medium" },
      ],
      evidenceEvents: [{ signalSlug: "one", url: "https://example.com/evidence" }],
    },
    args: { date: "2026-08-24", limit: 1, offset: 0 },
    sourceUrl: "https://api.highsignal.app/data/daily?date=2026-08-24",
  });
  assert.equal(result.items?.[0]?.slug, "one");
  assert.equal(result.items?.[0]?.confidence, "high");
  assert.equal(result.total, 2);
  assert.equal(result.nextOffset, 1);
  assert.equal(result.hasMore, true);
});

test("High Signal daily tool fails closed when the signals collection is absent", () => {
  const app = APP_DEFINITIONS["high-signal"];
  assert.throws(
    () =>
      normalizeToolResult({
        app,
        toolName: "get_daily_signals",
        tool: app.tools.get_daily_signals!,
        payload: { schemaVersion: "1", date: "2026-08-24" },
        args: { limit: 10, offset: 0 },
        sourceUrl: "https://api.highsignal.app/data/daily",
      }),
    /missing its public collection/i,
  );
});

test("High Signal evidence tool preserves one signal's bounded proof trail", () => {
  const app = APP_DEFINITIONS["high-signal"];
  const result = normalizeToolResult({
    app,
    toolName: "get_signal_evidence",
    tool: app.tools.get_signal_evidence!,
    payload: {
      schemaVersion: "1",
      signal: { slug: "daily-signal", confidence: "high" },
      evidenceEventCount: 2,
      evidenceEvents: [
        { sourceType: "scmp", url: "https://www.scmp.com/example" },
        { sourceType: "hackernews", url: "https://news.ycombinator.com/item?id=1" },
      ],
    },
    args: { slug: "daily-signal" },
    sourceUrl: "https://api.highsignal.app/signals/daily-signal/evidence",
  });
  assert.equal(result.item?.evidenceEventCount, 2);
  assert.equal(Array.isArray(result.item?.evidenceEvents), true);
});

test("new public catalogs normalize only their approved collections", () => {
  const curriculum = normalizeToolResult({
    app: APP_DEFINITIONS["swe-interview-prep"],
    toolName: "search_curriculum",
    tool: APP_DEFINITIONS["swe-interview-prep"].tools.search_curriculum!,
    payload: { concepts: [{ id: "load-balancing" }], tracks: [{ id: "backend" }], roadmaps: [] },
    args: { kind: "concept", limit: 10, offset: 0 },
    sourceUrl: "https://learn.significanthobbies.com/curriculum/catalog.json",
  });
  assert.deepEqual(curriculum.items?.map(({ id }) => id), ["load-balancing"]);

});

test("SWE Interview Prep preserves the product-owned daily, progress, and verification projections", () => {
  const app = APP_DEFINITIONS["swe-interview-prep"];
  const dailyPayload = {
    priority: { kind: "retention", concept: { id: "load-balancing" } },
    trackingPolicy: { readOnly: true, masterySource: "product-evidence" },
  };
  const progressPayload = {
    progress: { concepts: { mastered: 3, learning: 4, untouched: 5 } },
    trackingPolicy: { readOnly: true, masterySource: "product-evidence" },
  };
  const verificationPayload = {
    state: "verification-required",
    concept: { id: "load-balancing" },
    questions: [
      {
        id: "check-load-balancing-mechanism",
        category: "mechanism",
        prompt: "Explain the mechanism.",
      },
    ],
    completionPolicy: "Product evidence only.",
  };
  const daily = normalizeToolResult({
    app,
    toolName: "get_daily_learning_priority",
    tool: app.tools.get_daily_learning_priority!,
    payload: dailyPayload,
    args: {},
    sourceUrl: "https://learn.significanthobbies.com/api/mcp/daily",
  });
  const progress = normalizeToolResult({
    app,
    toolName: "get_learning_progress",
    tool: app.tools.get_learning_progress!,
    payload: progressPayload,
    args: {},
    sourceUrl: "https://learn.significanthobbies.com/api/mcp/progress",
  });
  const verification = normalizeToolResult({
    app,
    toolName: "get_current_learning_check",
    tool: app.tools.get_current_learning_check!,
    payload: verificationPayload,
    args: {},
    sourceUrl: "https://learn.significanthobbies.com/api/mcp/verification",
  });
  assert.deepEqual(daily.item, dailyPayload);
  assert.deepEqual(progress.item, progressPayload);
  assert.deepEqual(verification.item, verificationPayload);
  assert.equal(JSON.stringify(verification.item).includes('"answer"'), false);
});

test("new public catalog tools fail closed when their required collection disappears", () => {
  assert.throws(
    () => normalizeToolResult({
      app: APP_DEFINITIONS["swe-interview-prep"],
      toolName: "search_curriculum",
      tool: APP_DEFINITIONS["swe-interview-prep"].tools.search_curriculum!,
      payload: { unexpected: [] },
      args: {},
      sourceUrl: "https://learn.significanthobbies.com/curriculum/catalog.json",
    }),
    /missing its public collection/i,
  );
});

for (const appId of Object.keys(APP_DEFINITIONS) as AppId[]) {
  test(`${appId} advertises explicit read-only tools`, async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = buildServer(appId, async () => Response.json({ items: [] }));
    const client = new Client({ name: "contract-test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const catalog = await client.listTools();
      assert.equal(catalog.tools.length, Object.keys(APP_DEFINITIONS[appId].tools).length);
      for (const tool of catalog.tools) {
        assert.equal(tool.annotations?.readOnlyHint, true);
        assert.equal(tool.annotations?.destructiveHint, false);
        assert.equal(tool.annotations?.idempotentHint, true);
        assert.ok(tool.inputSchema);
        assert.ok(tool.outputSchema);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
}


test("High Signal installed methods retain their original response semantics", () => {
  const app = APP_DEFINITIONS["high-signal"];
  const normalize = (toolName: string, payload: unknown, args: Record<string, unknown> = {}) =>
    normalizeToolResult({ app, toolName, tool: app.tools[toolName]!, payload, args,
      sourceUrl: "https://highsignal.app/signals.json" });
  const brief = { editionDate: "2026-09-07", publishStatus: "pending", stocks: [] };
  assert.equal(normalize("get_daily_brief", brief).item?.publishStatus, "pending");
  const signals = [{ slug: "alpha", title: "Alpha" }, { slug: "beta", title: "Beta" }];
  assert.deepEqual(normalize("search_signals", { signals }, { q: "beta" }).items?.map(x => x.slug), ["beta"]);
  assert.equal(normalize("get_signal", { signals }, { slug: "alpha" }).item?.slug, "alpha");
  assert.throws(() => normalize("get_signal", { signals }, { slug: "missing" }), /not found/i);
  const trackRecord = normalize("get_track_record", { cohort: "live", buckets: [{ hit: 2, miss: 1 }] });
  assert.equal(trackRecord.items?.[0]?.hit, 2);
  assert.deepEqual(trackRecord.sourceEvidence, { trackRecord: { cohort: "live" } });
  assert.equal(app.operations.trackRecord!.path({}), "/track-record?cohort=live");
  assert.throws(() => normalize("get_track_record", { cohort: "live", buckets: [] }, { cohort: "backfill" }), /different track record cohort/i);
  assert.throws(() => normalize("get_source_accuracy", { live: [] }, { cohort: "backfill" }), /missing its public collection/i);
});

test("TechData discovery uses the public workbench and preserves partial search evidence", async () => {
  const podcasts = { id: "podcasts", ok: true, count: 1 };
  const papers = { id: "papers", ok: false, count: 0, reason: "timeout" };
  const provenance = { podcasts: { source: "High Signal Podcasts", sourceUrl: "https://podcasts.highsignal.app" } };
  const hits = [{ id: "episode-1", collection: "podcasts", title: "Python", href: "/podcasts/episodes/episode-1/" }];
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://data.highsignal.app");
    if (url.pathname === "/api/collections") {
      return Response.json({ collections: [{ id: "podcasts", provenance: provenance.podcasts }, { id: "ph" }] });
    }
    assert.equal(url.pathname, "/api/search");
    assert.equal(url.searchParams.get("limit"), "1");
    if (url.searchParams.get("q") === "malformed") return Response.json({ collections: [podcasts] });
    assert.equal(url.searchParams.get("q"), "python & rust");
    return Response.json({ hits, collections: [podcasts, papers], provenance });
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("techdata", fetchImpl);
  const client = new Client({ name: "techdata-discovery-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    for (const name of ["list_techdata_collections", "search_techdata", "search_food_products"]) {
      assert.equal(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
    }
    const collections = await client.callTool({ name: "list_techdata_collections", arguments: {} });
    const result = collections.structuredContent as { items?: Array<{ id: string }> };
    assert.deepEqual(result.items?.map(({ id }) => id), ["podcasts", "ph"]);
    const search = await client.callTool({ name: "search_techdata", arguments: { q: "python & rust", limit: 1 } });
    assert.deepEqual((search.structuredContent as { item?: unknown }).item,
      { hits, collections: [podcasts, papers], provenance });
    const malformed = await client.callTool({ name: "search_techdata", arguments: { q: "malformed", limit: 1 } });
    assert.equal(malformed.isError, true);
    assert.equal((malformed.structuredContent as { error?: { code?: string } }).error?.code, "invalid_upstream_response");
  } finally {
    await client.close();
    await server.close();
  }
});

test("TechData Product Hunt browse retains page bounds, product links, and the export date", () => {
  const app = APP_DEFINITIONS.techdata;
  const toolName = "browse_product_hunt_catalog";
  const tool = app.tools[toolName]!;
  const args = { page: 693, offset: 92, limit: 10 };
  const path = app.operations.productHuntCatalog!.path(args);
  assert.equal(path, "/api/ph/catalog/693?limit=10&offset=92");
  assert.equal(tool.inputSchema.page!.safeParse(0).success, false);
  assert.equal(tool.inputSchema.limit!.safeParse(51).success, false);
  const row = { slug: "product", publicUrl: "https://data.highsignal.app/ph/products/product/" };
  const provenance = {
    exportedAt: "2026-10-10", collectedAt: null, catalogPage: 693, catalogPages: 693, catalogProducts: 69293,
  };
  const result = normalizeToolResult({
    app, toolName, tool, args, sourceUrl: "https://data.highsignal.app" + path,
    payload: { rows: [row], offset: 92, limit: 10, total: 93, provenance },
  });
  assert.deepEqual(result.items, [row]);
  assert.equal(result.total, 93);
  assert.equal(result.hasMore, false);
  assert.equal(result.nextOffset, null);
  assert.deepEqual(result.sourceEvidence, { provenance });
});

test("TechData Product Hunt returns one exact published record from a bounded public shard", async () => {
  const app = APP_DEFINITIONS.techdata;
  const item = {
    slug: "notion",
    name: "Notion",
    description: "Source-provided description",
    producthunt_url: "https://www.producthunt.com/products/notion",
  };
  const expectedSource = "https://data.highsignal.app/data/ph/publication/products/04.json";
  const requests: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    requests.push(String(input));
    return Response.json([{ slug: "other-product", name: "Other product" }, item]);
  };

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("techdata", fetchImpl);
  const client = new Client({ name: "techdata-product-hunt-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const name = "get_product_hunt_product";
    const { tools } = await client.listTools();
    assert.equal(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);

    const result = await client.callTool({ name, arguments: { slug: "notion" } });
    assert.deepEqual(requests, [expectedSource]);
    const payload = result.structuredContent as { item?: unknown; provenance?: Array<{ url: string }> };
    assert.deepEqual(payload.item, item);
    assert.equal(payload.provenance?.[0]?.url, expectedSource);

    const missing = await client.callTool({ name, arguments: { slug: "missing" } });
    assert.equal((missing.structuredContent as { error?: { code?: string } }).error?.code, "not_found");
    assert.equal(app.tools[name]!.inputSchema.slug!.safeParse("../notion").success, false);
  } finally {
    await client.close();
    await server.close();
  }
});

test("TechData retains Reddit community expiry, filters, provenance and the export link", async () => {
  const query = {
    q: "agents",
    coverage: ["complete", "partial"],
    date: ["2026-11-23", "2026-11-24"],
    sort: "date:desc",
  };
  const provenance = { source: "Reddit, via Reddit Insights capture runs", collectedAt: "2026-11-24" };
  const row = { subreddit: "AI_Agents", date: "2026-11-24", revision: "a".repeat(40), coverage: "complete" };
  const downloadUrl = "https://data.highsignal.app/api/reddit/communities/export?download=1&format=json";
  const requests: URL[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    if (url.pathname === "/api/reddit/communities/export") {
      return Response.json({ data: { format: "json", rowCount: 1, availability: "current", downloadUrl }, provenance });
    }
    const availability = url.searchParams.get("q") === "expired" ? "expired" : "current";
    const rows = availability === "expired" ? [] : [row];
    return Response.json({ rows, total: rows.length, availability, provenance });
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("techdata", fetchImpl);
  const client = new Client({ name: "techdata-reddit-communities-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const names = ["browse_reddit_communities", "export_reddit_communities"] as const;
    const { tools } = await client.listTools();
    for (const name of names) assert.equal(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
    const [current, expired, download] = await Promise.all([
      client.callTool({ name: names[0], arguments: { ...query, limit: 5, offset: 1 } }),
      client.callTool({ name: names[0], arguments: { q: "expired" } }),
      client.callTool({ name: names[1], arguments: { ...query, format: "json" } }),
    ]);
    const currentList = toolResultSchema.parse(current.structuredContent);
    assert.equal(currentList.item?.availability, "current");
    assert.deepEqual(currentList.item?.rows, [row]);
    assert.deepEqual(currentList.sourceEvidence, { provenance });
    const expiredList = toolResultSchema.parse(expired.structuredContent);
    assert.equal(expiredList.item?.availability, "expired");
    assert.deepEqual(expiredList.item?.rows, []);
    const exported = toolResultSchema.parse(download.structuredContent);
    assert.deepEqual(exported.item, { format: "json", rowCount: 1, availability: "current", downloadUrl });

    const filtered = requests.find((url) => url.searchParams.get("limit") === "5")!;
    assert.equal(filtered.origin + filtered.pathname, "https://data.highsignal.app/api/reddit/communities");
    assert.deepEqual(filtered.searchParams.getAll("coverage"), query.coverage);
    assert.deepEqual(filtered.searchParams.getAll("date"), query.date);
    assert.equal(filtered.searchParams.get("sort"), query.sort);
    assert.equal(filtered.searchParams.get("offset"), "1");
    assert.equal(requests.find((url) => url.pathname.endsWith("/export"))?.searchParams.has("download"), false);
    const invalid = await client.callTool({ name: names[0], arguments: { date: ["../snapshots"] } });
    assert.equal(invalid.isError, true);
    assert.equal(requests.length, 3);
  } finally {
    await client.close();
    await server.close();
  }
});

test("TechData exposes exact Reddit capture reads and denies expired or mismatched evidence", async () => {
  const revision = "ab".repeat(32);
  const prefix = revision.slice(0, 12);
  const capture = {
    subreddit: "AI_Agents",
    date: "2026-11-24",
    source: { revision },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const selected = { subreddit: capture.subreddit, date: capture.date, revision };
  const provenance = { source: "Reddit, via Reddit Insights capture runs", revision };
  const base = "/api/reddit/captures/2026-11-24/AI_Agents";
  let commentOverride: Record<string, unknown> = {};
  const requests: URL[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    const query = url.searchParams.get("q");
    if (query === "removed") {
      return Response.json({ error: "revision-removed", internal: "fixture-private-upstream-error" }, { status: 410 });
    }
    if (url.pathname.toLowerCase().startsWith(base.toLowerCase() + "/export/")) {
      const kind = url.pathname.endsWith("/comments") ? "comments" : "posts";
      const format = url.searchParams.get("format") ?? "csv";
      const download = new URL(url);
      download.searchParams.set("download", "1");
      if (query === "foreign-link") download.hostname = "unrelated.invalid";
      if (query === "canonical-case") download.pathname = base + "/export/" + kind;
      if (query === "wrong-filter") download.searchParams.delete("q");
      return Response.json({ data: { kind, format, rowCount: 2, downloadUrl: download.href, capture }, provenance });
    }
    if (url.pathname.startsWith(base + "/posts/")) {
      const id = url.pathname.endsWith("/mismatch") ? "other" : "thread";
      return Response.json({
        post: { id, body: "retained thread" }, comments: [{ id: "reply", postId: id, parentId: "t3_thread", ...commentOverride }],
        retainedComments: 2, offset: 1, capture, provenance,
      });
    }
    const selectedCapture = query === "wrong-revision"
      ? { ...capture, source: { revision: prefix + "0".repeat(52) } }
      : query === "expired-payload"
        ? { ...capture, expiresAt: "2026-01-01T00:00:00Z" } : capture;
    return Response.json({ rows: [{ id: "thread", title: "retained thread" }], total: 2, offset: 1, capture: selectedCapture, provenance });
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("techdata", fetchImpl);
  const client = new Client({ name: "techdata-reddit-capture-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const browse = "browse_reddit_threads";
    const detail = "get_reddit_thread";
    const exp = "export_reddit_capture";
    const { tools } = await client.listTools();
    for (const name of [browse, detail, exp]) {
      assert.equal(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
    }
    const outcomes = await Promise.all([
      client.callTool({ name: browse, arguments: { ...selected, q: "agents", label: ["Tooling", "Help"], score: "3..20", sort: "score:asc", offset: 1 } }),
      client.callTool({ name: detail, arguments: { ...selected, revision: prefix, post_id: "thread", limit: 1, offset: 1 } }),
      client.callTool({ name: exp, arguments: { ...selected, kind: "posts", format: "json", q: "agents" } }),
      client.callTool({ name: exp, arguments: { ...selected, kind: "comments" } }),
    ]);
    for (const outcome of outcomes) assert.notEqual(outcome.isError, true, JSON.stringify(outcome.structuredContent));
    const [threads, thread, postsFile, commentsFile] = outcomes.map((result) => toolResultSchema.parse(result.structuredContent));
    assert.deepEqual(threads?.item?.rows, [{ id: "thread", title: "retained thread" }]);
    assert.deepEqual(threads?.sourceEvidence, { provenance });
    assert.deepEqual(thread?.item?.comments, [{ id: "reply", postId: "thread", parentId: "t3_thread" }]);
    assert.equal(thread?.item?.retainedComments, 2);
    const readThread = () => client.callTool({ name: detail, arguments: { ...selected, post_id: "thread" } });
    commentOverride = { parentId: "t1_earlier" };
    assert.notEqual((await readThread()).isError, true);
    for (commentOverride of [
      { id: undefined }, { id: "bad/id" }, { postId: "another" }, { parentId: undefined },
      { parentId: "t3_elsewhere" }, { parentId: "t1_reply" }, { parentId: "t1_" },
    ]) {
      const invalidComment = await readThread();
      assert.equal(invalidComment.isError, true);
      assert.equal(toolResultSchema.parse(invalidComment.structuredContent).error?.code, "invalid_upstream_response");
    }
    commentOverride = {};
    assert.equal(postsFile?.item?.kind, "posts");
    assert.equal(postsFile?.item?.format, "json");
    assert.equal(commentsFile?.item?.kind, "comments");
    const canonical = await client.callTool({
      name: exp, arguments: { ...selected, subreddit: "ai_agents", kind: "posts", q: "canonical-case" },
    });
    const canonicalLink = toolResultSchema.parse(canonical.structuredContent).item?.downloadUrl;
    assert.equal(typeof canonicalLink, "string");
    assert.match(String(canonicalLink), /AI_Agents/);
    const listRequest = requests.find((url) => url.pathname === base + "/posts");
    assert.equal(listRequest?.searchParams.get("v"), prefix);
    assert.deepEqual(listRequest?.searchParams.getAll("label"), ["Tooling", "Help"]);
    assert.equal(listRequest?.searchParams.get("offset"), "1");
    assert.equal(listRequest?.searchParams.get("score"), "3..20");
    assert.equal(requests.find((url) => url.pathname === base + "/export/posts")?.searchParams.has("download"), false);
    const before = requests.length;
    const removed = await client.callTool({ name: browse, arguments: { ...selected, q: "removed" } });
    assert.equal(removed.isError, true);
    const removedResult = toolResultSchema.parse(removed.structuredContent);
    assert.equal(removedResult.error?.code, "not_found");
    assert.match(removedResult.error?.message ?? "", /expired or was removed/);
    assert.ok(!JSON.stringify(removedResult).includes("fixture-private-upstream-error"));
    assert.equal(requests.length, before + 1, "a removed revision is never retried");
    const invalid = await Promise.all([
      client.callTool({ name: browse, arguments: { ...selected, q: "wrong-revision" } }),
      client.callTool({ name: detail, arguments: { ...selected, post_id: "mismatch" } }),
      client.callTool({ name: exp, arguments: { ...selected, kind: "posts", q: "foreign-link" } }),
      client.callTool({ name: exp, arguments: { ...selected, kind: "posts", q: "wrong-filter" } }),
    ]);
    for (const response of invalid) {
      assert.equal(response.isError, true);
      assert.equal(toolResultSchema.parse(response.structuredContent).error?.code, "invalid_upstream_response");
    }
    const expired = await client.callTool({ name: browse, arguments: { ...selected, q: "expired-payload" } });
    assert.equal(toolResultSchema.parse(expired.structuredContent).error?.code, "not_found");
    const requestCount = requests.length;
    const invalidSelector = await client.callTool({ name: browse, arguments: { ...selected, revision: "../catalog" } });
    assert.equal(invalidSelector.isError, true);
    assert.equal(requests.length, requestCount, "reject invalid selectors before fetching");
  } finally {
    await client.close();
    await server.close();
  }
});

test("TechData exposes Nomad filters and public podcast browsing over MCP", async () => {
  const app = APP_DEFINITIONS.techdata;
  const provenance = { source: "Fixture source", collectedAt: "2026-11-30" };
  const place = { slug: "fixture-place", name: "Fixture Place", population: null };
  const comparison = {
    comparisonPath: "/nomad/compare/?places=fixture-place%2Cother-place",
    places: [place, { slug: "other-place", name: "Other Place" }],
    metrics: [{
      id: "cost_for_nomad_usd_per_month",
      label: "Nomad / month",
      type: "money",
      values: [
        { value: null, display: "Not available", unusualSourceEstimate: false },
        { value: 32000, display: "$32,000", unusualSourceEstimate: true },
      ],
    }],
  };
  const nomadExport = {
    format: "json",
    rowCount: 5,
    downloadUrl: "https://data.highsignal.app/api/nomad/export?profile=family&country=Japan&country=South+Korea&format=json&download=1",
  };
  const episode = { id: "episode-1", title: "Fixture Podcast" };
  const person = { slug: "verified-speaker", name: "Verified Speaker" };
  const claim = { id: "claim-1", attributionStatus: "speaker_unverified", personName: null };
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://data.highsignal.app");
    switch (url.pathname) {
      case "/api/nomad/places":
        assert.deepEqual(url.searchParams.getAll("country"), ["Japan", "South Korea"]);
        assert.equal(url.searchParams.get("profile"), "family");
        assert.equal(url.searchParams.get("cost"), "..1500");
        assert.equal(url.searchParams.get("sort"), "-internet_mbps");
        assert.equal(url.searchParams.get("offset"), "2");
        return Response.json({ rows: [place], total: 5, provenance });
      case "/api/nomad/export":
        assert.deepEqual(url.searchParams.getAll("country"), ["Japan", "South Korea"]);
        assert.equal(url.searchParams.get("profile"), "family");
        assert.equal(url.searchParams.get("format"), "json");
        assert.equal(url.searchParams.has("download"), false);
        return Response.json({ data: nomadExport, provenance });
      case "/api/nomad/places/fixture-place":
        return Response.json({ data: place, provenance });
      case "/api/nomad/compare":
        assert.equal(url.searchParams.get("places"), "fixture-place,other-place");
        return Response.json({ data: comparison, provenance });
      case "/api/podcasts/episodes":
        assert.equal(url.searchParams.get("show"), "fixture-show");
        return Response.json({ data: { sources: [episode], total: 3 }, provenance });
      case "/api/podcasts/episodes/episode-1":
        return Response.json({ data: { source: episode, claims: [claim] }, provenance });
      case "/api/podcasts/people":
        assert.equal(url.searchParams.get("q"), "verified & available");
        return Response.json({ data: { people: [person], total: 1 }, provenance });
      case "/api/podcasts/people/verified-speaker":
        return Response.json({ data: { person, claims: [] }, provenance });
      default:
        throw new Error(`Unexpected TechData request: ${url.pathname}`);
    }
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("techdata", fetchImpl);
  const client = new Client({ name: "techdata-catalog-browse-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    const cases = [
      { name: "search_nomad_places", args: {
        country: ["Japan", "South Korea"], profile: "family", cost: "..1500", sort: "-internet_mbps",
        limit: 1, offset: 2,
      }, expected: { items: [place], nextOffset: 3, hasMore: true } },
      { name: "export_nomad_places", args: {
        country: ["Japan", "South Korea"], profile: "family", format: "json",
      }, expected: { item: nomadExport } },
      { name: "get_nomad_place", args: { slug: place.slug }, expected: { item: place } },
      { name: "compare_nomad_places", args: { places: [place.slug, "other-place"] }, expected: { item: comparison, truncated: false } },
      { name: "search_podcast_episodes", args: { show: "fixture-show", limit: 1 }, expected: { items: [episode], nextOffset: 1 } },
      { name: "get_podcast_episode", args: { id: episode.id }, expected: { item: { source: episode, claims: [claim] } } },
      { name: "search_podcast_people", args: { q: "verified & available" }, expected: { items: [person], hasMore: false } },
      { name: "get_podcast_person", args: { slug: person.slug }, expected: { item: { person, claims: [] } } },
    ];
    for (const { name, args, expected } of cases) {
      assert.equal(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
      const payload = result.structuredContent as Record<string, unknown>;
      assert.deepEqual(payload.sourceEvidence, { provenance });
      for (const [key, value] of Object.entries(expected)) assert.deepEqual(payload[key], value);
    }
    assert.equal(app.tools.get_podcast_episode!.inputSchema.id!.safeParse("..").success, false);
    assert.equal(app.tools.search_nomad_places!.inputSchema.cost!.safeParse("..").success, false);
    assert.equal(app.tools.export_nomad_places!.inputSchema.format!.safeParse("html").success, false);
    const comparisonPlaces = app.tools.compare_nomad_places!.inputSchema.places!;
    assert.equal(comparisonPlaces.safeParse([place.slug, place.slug]).success, false);
    assert.equal(comparisonPlaces.safeParse([place.slug, "../other-place"]).success, false);
    assert.equal(comparisonPlaces.safeParse([place.slug]).success, false);
  } finally {
    await client.close();
    await server.close();
  }
});

test("TechData MCP exposes paginated public reading paths and rankings with source evidence", async () => {
  const path = { id: "fixture-path", title: "Fixture path", status: "published", papers: [
    { id: "paper-2", title: "Second by ID, first in the path" },
    { id: "paper-1", title: "First by ID, second in the path" },
  ] };
  const sharedDoi = "https://doi.org/10.1234/published-table";
  const works = [
    { title: "Attention one", doi: sharedDoi, global_citations: 500, in_corpus_citations: 7 },
    { title: "Attention two", doi: sharedDoi, global_citations: 300, in_corpus_citations: 4 },
    { title: "Different topic", global_citations: 200, in_corpus_citations: 1 },
    { title: "Only arXiv", arxiv_id: "2501.01234", global_citations: 100, in_corpus_citations: 1 },
  ];
  const author = { author: "Example Author", n_papers: 14, top_arxiv_ids: ["2401.01234"] };
  const provenance = { source: "Public export", collectedAt: "2026-11-30" };
  const payloads: Record<string, unknown> = {
    "/api/papers/paths": { rows: [path] },
    "/api/papers/paths/fixture-path": path,
    "/api/papers/cited-works": { rows: works },
    "/api/papers/authors": { rows: [author] },
  };
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://data.highsignal.app");
    assert.equal(url.search, "");
    assert.ok(Object.hasOwn(payloads, url.pathname), url.pathname);
    return Response.json({ data: payloads[url.pathname], provenance });
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("techdata", fetchImpl);
  const client = new Client({ name: "techdata-paper-views-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    const cases = [
      { name: "search_paper_reading_paths", args: { q: "fixture", limit: 1 }, expected: { items: [path], total: 1 } },
      { name: "get_paper_reading_path", args: { id: path.id }, expected: { item: path } },
      { name: "search_top_cited_works", args: { q: "Attention", limit: 1 }, expected: { items: [works[0]], total: 2, nextOffset: 1 } },
      { name: "search_top_cited_works", args: { q: "Attention", limit: 1, offset: 1 }, expected: { items: [works[1]], total: 2, nextOffset: null } },
      { name: "search_top_research_authors", args: { q: "2401.01234", limit: 1 }, expected: { items: [author], total: 1 } },
      { name: "get_top_cited_work", args: { id: sharedDoi, title: works[1]!.title }, expected: { item: works[1] } },
      { name: "get_top_cited_work", args: { id: works[2]!.title }, expected: { item: works[2] } },
      { name: "get_top_cited_work", args: { id: works[3]!.arxiv_id }, expected: { item: works[3] } },
      { name: "get_top_research_author", args: { id: author.author }, expected: { item: author } },
    ];
    for (const { name, args, expected } of cases) {
      assert.equal(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
      const payload = result.structuredContent as Record<string, unknown>;
      assert.deepEqual(payload.sourceEvidence, { provenance });
      for (const [key, value] of Object.entries(expected)) assert.deepEqual(payload[key], value);
    }
    const ambiguousWork = await client.callTool({ name: "get_top_cited_work", arguments: { id: sharedDoi } });
    assert.equal(ambiguousWork.isError, true);
    assert.match(JSON.stringify(ambiguousWork.structuredContent), /Supply the exact title/);
    const partialAuthor = await client.callTool({ name: "get_top_research_author", arguments: { id: "Example" } });
    assert.equal(partialAuthor.isError, true);
    const authorError = partialAuthor.structuredContent as { error?: { code: string } };
    assert.equal(authorError.error?.code, "not_found");
    assert.equal(APP_DEFINITIONS.techdata.tools.get_paper_reading_path!.inputSchema.id!.safeParse("../paths").success, false);
  } finally {
    await client.close();
    await server.close();
  }
});

test("TechData Food preserves bounded API paths, exact recipe lookup, and source basis", () => {
  const app = APP_DEFINITIONS.techdata;
  const querySchema = app.tools.search_food_products!.inputSchema.q!;
  assert.equal(querySchema.safeParse("a-b-c-d-e-f-g-h-i-j-k-l-m").success, false);
  assert.equal(querySchema.safeParse("a-b-c-d-e-f-g-h-i-j-k-l").success, true);
  assert.equal(app.operations.products!.path({ q: "peanut butter", limit: 2, offset: 4 }),
    "/api/products?q=peanut+butter&page=3&pageSize=2");
  const categorySchema = app.tools.search_food_products!.inputSchema.category!;
  assert.equal(categorySchema.safeParse("protein_bar").success, true);
  assert.equal(categorySchema.safeParse("snacks").success, false);
  assert.equal(app.operations.products!.path({ category: "protein_bar", limit: 2, offset: 2 }),
    "/api/products?category=protein_bar&page=2&pageSize=2");
  assert.equal(app.operations.products!.path({ q: "peanut butter", category: "spread", limit: 2, offset: 0 }),
    "/api/products?q=peanut+butter&category=spread&page=1&pageSize=2");
  assert.throws(() => app.operations.products!.path({ q: "beans", limit: 3, offset: 1 }),
    /multiple of the requested limit/i);
  const productId = "prd_69de458df3a93c70d7da841d";
  assert.equal(app.operations.product!.path({ id: productId }), `/api/products/${productId}`);
  assert.equal(app.tools.get_food_product!.inputSchema.id!.safeParse("..").success, false);
  assert.equal(app.tools.get_food_product!.inputSchema.id!.safeParse(`${productId}.md`).success, false);
  assert.equal(app.operations.recipes!.path({ q: "tofu", dietary: "all", sort: "curated" }),
    "/api/recipes?q=tofu&dietary=all&sort=curated");
  const recipe = { id: "easy-tofu", title: "Easy tofu", url: "https://publisher.example/recipe",
    nutrition: { protein: 18, servingBasis: "1 of 4 servings", sourceNote: "Publisher estimate" } };
  const detail = normalizeToolResult({ app, toolName: "get_vegetarian_recipe", tool: app.tools.get_vegetarian_recipe!,
    payload: { recipes: [recipe], total: 1, collectionTotal: 50, collectedAt: "2026-11-12" },
    args: { id: "easy-tofu" }, sourceUrl: "https://food.significanthobbies.com/api/recipes" });
  assert.deepEqual(detail.item, recipe);
  assert.equal(detail.freshness, "2026-11-12");
  assert.throws(() => normalizeToolResult({ app, toolName: "get_vegetarian_recipe", tool: app.tools.get_vegetarian_recipe!,
    payload: { recipes: [recipe] }, args: { id: "missing" }, sourceUrl: "https://food.significanthobbies.com/api/recipes" }),
  /not found/i);

  const upstreamRows = Array.from({ length: 10 }, (_, index) => ({ id: `row-${index + 10}` }));
  const secondProductPage = normalizeToolResult({ app, toolName: "search_food_products", tool: app.tools.search_food_products!,
    payload: { products: upstreamRows, pagination: { page: 2, pageSize: 10, total: 50, pages: 5 } },
    args: { limit: 10, offset: 10 }, sourceUrl: "https://food.significanthobbies.com/api/products?page=2&pageSize=10" });
  assert.equal(secondProductPage.total, 50);
  assert.equal(secondProductPage.items?.length, 10);
  assert.equal(secondProductPage.items?.[0]?.id, "row-10");
  assert.equal(secondProductPage.nextOffset, 20);
  assert.equal(secondProductPage.hasMore, true);

  const fiftyRecipes = Array.from({ length: 50 }, (_, index) => ({ id: `recipe-${index}`, title: "Tofu" }));
  const secondRecipePage = normalizeToolResult({ app, toolName: "search_vegetarian_recipes", tool: app.tools.search_vegetarian_recipes!,
    payload: { recipes: fiftyRecipes, total: 50, collectionTotal: 50, collectedAt: "2026-11-12" },
    args: { limit: 20, offset: 20 }, sourceUrl: "https://food.significanthobbies.com/api/recipes" });
  assert.equal(secondRecipePage.total, 50);
  assert.equal(secondRecipePage.items?.length, 20);
  assert.equal(secondRecipePage.items?.[0]?.id, "recipe-20");
  assert.equal(secondRecipePage.nextOffset, 40);
  const lastRecipePage = normalizeToolResult({ app, toolName: "search_vegetarian_recipes", tool: app.tools.search_vegetarian_recipes!,
    payload: { recipes: fiftyRecipes, total: 50, collectedAt: "2026-11-12" },
    args: { limit: 20, offset: 40 }, sourceUrl: "https://food.significanthobbies.com/api/recipes" });
  assert.equal(lastRecipePage.items?.length, 10);
  assert.equal(lastRecipePage.nextOffset, null);
});

test("TechData paper and podcast collection tools preserve bounded source evidence", () => {
  const app = APP_DEFINITIONS.techdata;
  assert.equal(app.operations.papers!.path({
    q: "distributed systems", list: "hot", year: "2020..2024", venue: "ICLR", decision: "Accept",
    topic: "Machine learning", sort: "title:asc", limit: 5, offset: 10,
  }), "/api/papers/papers?q=distributed+systems&list=hot&year=2020..2024&venue=ICLR&decision=Accept&topic=Machine+learning&sort=title%3Aasc&limit=5&offset=10");
  assert.equal(app.operations.paper!.path({ id: "arxiv:1603.04467" }), "/api/papers/papers/arxiv%3A1603.04467");
  assert.equal(app.operations.podcastClaims!.path({ q: "model", person: "Ada", type: "prediction", from: "2026-01-01", to: "2026-02-01" }),
    "/api/podcasts/claims?q=model&person=Ada&type=prediction&from=2026-01-01&to=2026-02-01");
  assert.equal(app.operations.podcastClaim!.path({ id: "claim-1", context: true }), "/api/podcasts/claims/claim-1?context=1");
  assert.equal(app.tools.search_public_papers!.inputSchema.year!.safeParse("2020..2024").success, true);
  assert.equal(app.tools.search_public_papers!.inputSchema.year!.safeParse("2020/2024").success, false);
  assert.equal(app.tools.search_public_papers!.inputSchema.sort!.safeParse("avg_rating:desc").success, true);
  assert.equal(app.tools.search_public_papers!.inputSchema.sort!.safeParse("invented:asc").success, false);
  assert.equal(app.tools.search_podcast_claims!.inputSchema.type!.safeParse("prediction").success, true);
  assert.equal(app.tools.search_podcast_claims!.inputSchema.type!.safeParse("invented").success, false);

  const sourceEvidence = { provenance: { source: "Research Papers (High Signal), CC-BY 4.0", sourceUrl: "https://papers.highsignal.app/data", via: "public site JSON exports", viaUrl: "https://papers.highsignal.app/data/top_papers.json" }, freshness: { topPapers: "2026-11-29" }, missing: [] };
  const paper = normalizeToolResult({ app, toolName: "search_public_papers", tool: app.tools.search_public_papers!,
    payload: { data: { rows: [{ id: "arxiv:1603.04467" }], total: 3, limit: 1, offset: 0 }, ...sourceEvidence },
    args: { limit: 1, offset: 0 }, sourceUrl: "https://data.highsignal.app/api/papers/papers?limit=1&offset=0" });
  assert.deepEqual(paper.items, [{ id: "arxiv:1603.04467" }]);
  assert.equal(paper.total, 3);
  assert.equal(paper.nextOffset, 1);
  assert.deepEqual(paper.sourceEvidence, sourceEvidence);

  const podcastEvidence = { provenance: { source: "High Signal Podcasts public API", sourceUrl: "https://podcasts.highsignal.app" } };
  const claims = normalizeToolResult({ app, toolName: "search_podcast_claims", tool: app.tools.search_podcast_claims!,
    payload: { data: { claims: [{ id: "claim-1", attributionStatus: "speaker_unverified", personName: null }] }, ...podcastEvidence },
    args: {}, sourceUrl: "https://data.highsignal.app/api/podcasts/claims" });
  assert.deepEqual(claims.items, [{ id: "claim-1", attributionStatus: "speaker_unverified", personName: null }]);
  assert.equal(claims.total, undefined);
  assert.equal(claims.nextOffset, undefined);
  assert.deepEqual(claims.sourceEvidence, podcastEvidence);
  assert.equal(toolResultSchema.safeParse(claims).success, true);
});

test("TechData preserves the publisher's ranking before applying source filters and pagination", () => {
  const app = APP_DEFINITIONS.techdata;
  const toolName = "list_ranked_public_papers";
  const tool = app.tools[toolName]!;
  const path = app.operations.paperRankings!.path;
  const options = {
    app,
    toolName,
    tool,
    sourceUrl: "https://papers.highsignal.app/data/sleepers.json",
    payload: [
      { paper_id: "openreview:first", title: "Published first", citation_count: 2 },
      { paper_id: "arxiv:middle", source: "arxiv", citation_count: 100 },
      { paper_id: "openreview:last", title: "Published third", citation_count: 30 },
    ],
  };
  assert.equal(path({ list: "hot", source: "arxiv", offset: 6 }), "/data/hot.json");
  assert.equal(path({ list: "sleepers" }), "/data/sleepers.json");
  assert.equal(tool.inputSchema.list!.safeParse("../private").success, false);
  const first = normalizeToolResult({ ...options, args: { source: "openreview", limit: 1, offset: 0 } });
  const second = normalizeToolResult({ ...options, args: { source: "openreview", limit: 1, offset: 1 } });
  assert.equal(first.total, 2);
  assert.equal(first.items?.[0]?.paper_id, "openreview:first");
  assert.equal(first.nextOffset, 1);
  assert.equal(second.items?.[0]?.paper_id, "openreview:last");
  assert.equal(second.nextOffset, null);
  assert.deepEqual(second.provenance, [{ label: "TechData", url: options.sourceUrl }]);
});


test("installed High Signal connector methods execute through MCP transport", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/brief/daily") return Response.json({ editionDate: "2026-09-07", stocks: [], publishStatus: "pending" });
    if (url.pathname === "/signals.json") return Response.json({ signals: [{ slug: "alpha", title: "Alpha" }] });
    if (url.pathname === "/track-record") {
      const cohort = url.searchParams.get("cohort");
      const buckets = cohort === "backfill" ? [{ hit: 5, miss: 4 }, { hit: 6, miss: 3 }] : [{ hit: 2, miss: 1 }];
      return Response.json({ cohort, buckets });
    }
    if (url.pathname === "/track-record/source-accuracy") {
      return Response.json({
        live: [{ sourceType: "official", hit: 0, miss: 1, hitRate: 0 }],
        backfill: [{ sourceType: "archive", hit: 1, miss: 0, hitRate: 1 }, { sourceType: "news", hitRate: null }],
      });
    }
    return Response.json({ error: "unexpected_path" }, { status: 404 });
  };
  const server = buildServer("high-signal", fetchImpl);
  const client = new Client({ name: "installed-connector-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    for (const [name, args] of [
      ["get_daily_brief", {}], ["search_signals", { q: "alpha" }],
      ["get_signal", { slug: "alpha" }], ["get_track_record", { limit: 3 }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, name);
      assert.equal((result.structuredContent as { ok?: boolean } | undefined)?.ok, true, name);
    }
    const replay = await client.callTool({ name: "get_track_record", arguments: { cohort: "backfill", limit: 1, offset: 1 } });
    assert.notEqual(replay.isError, true);
    const replayResult = toolResultSchema.parse(replay.structuredContent);
    assert.deepEqual(replayResult.sourceEvidence, { trackRecord: { cohort: "backfill" } });
    assert.deepEqual(replayResult.items, [{ hit: 6, miss: 3 }]);
    assert.equal(replayResult.total, 2);
    assert.equal(replayResult.nextOffset, null);
    const invalid = await client.callTool({ name: "get_track_record", arguments: { cohort: "all" } });
    assert.equal(invalid.isError, true);
    const sourceAccuracy = async (args: Record<string, unknown>) => toolResultSchema.parse(
      (await client.callTool({ name: "get_source_accuracy", arguments: args })).structuredContent,
    );
    const liveAccuracy = await sourceAccuracy({});
    assert.deepEqual(liveAccuracy.sourceEvidence, { sourceAccuracy: { cohort: "live" } });
    assert.deepEqual(liveAccuracy.items, [{ sourceType: "official", hit: 0, miss: 1, hitRate: 0 }]);
    const backfillAccuracy = await sourceAccuracy({ cohort: "backfill", limit: 1, offset: 1 });
    assert.deepEqual(backfillAccuracy.sourceEvidence, { sourceAccuracy: { cohort: "backfill" } });
    assert.deepEqual(backfillAccuracy.items, [{ sourceType: "news", hitRate: null }]);
    assert.equal(backfillAccuracy.total, 2);
  } finally { await client.close(); await server.close(); }
});

test("TechData podcast collection statistics retain public counts, policy, and provenance", async () => {
  const stats = {
    catalogEpisodes: 9452,
    episodes: 1242,
    people: 959,
    publishedClaims: 32746,
    publishedReferences: 1152,
    transcriptEpisodes: 1249,
    trustedShows: 23,
    trustPolicy: {
      withheldShows: 2,
      wording: "Two shows with unsafe diarization are withheld; unverified speakers inside trusted shows are labeled and excluded from people counts.",
    },
  };
  const provenance = {
    source: "High Signal Podcasts",
    sourceUrl: "https://podcasts.highsignal.app",
    via: "public API",
    viaUrl: "https://api.podcasts.highsignal.app/api/stats",
    collectedAt: null,
    fetchedAt: "2026-12-01T07:39:26.890Z",
    note: "Live read of published claims. Withheld shows stay out; unverified speakers are labelled, never guessed.",
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.equal(String(input), "https://data.highsignal.app/api/podcasts/stats");
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return Response.json({ data: stats, provenance });
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer("techdata", fetchImpl);
  const client = new Client({ name: "techdata-podcast-stats-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    const name = "get_podcast_collection_stats";
    assert.equal(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
    const result = toolResultSchema.parse((await client.callTool({ name, arguments: {} })).structuredContent);
    assert.deepEqual(result.item, stats);
    assert.deepEqual(result.sourceEvidence, { provenance });
  } finally {
    await client.close();
    await server.close();
  }
});

async function checkFoodSource(techdata: boolean) {
  const sourceOrigin = techdata ? "https://data.highsignal.app" : "https://food.significanthobbies.com";
  const prefix = techdata ? "/api/food" : "/api";
  const provenance = { source: "Significant Hobbies Food", sourceUrl: "https://food.significanthobbies.com", fetchedAt: "2026-12-01T00:00:00Z", collectedAt: null };
  const upstream = (data: unknown) => techdata
    ? Response.json({ data, provenance }, { headers: { "last-modified": "Fri, 04 Dec 2026 00:00:00 GMT" } })
    : Response.json(data);
  const product = { id: "prd_69de458df3a93c70d7da841d", name: "Lentil protein", nutrition: {
    proteinGrams: 24, basis: "per_100g", observedAt: "2026-10-01T00:00:00Z", status: "unverified",
  }, sourceRecords: [{ sourceUrl: "https://world.openfoodfacts.org/product/123" }] };
  const exportProducts: Array<Record<string, unknown>> = [
    { ...product, name: '=Lentil, "protein"\nblend', brand: 'Brand, "One"\nLtd', category: "protein_powder",
      nutritionStatus: "unverified",
      nutrition: { proteinGrams: 24.4, calories: null, basis: "per_100g", observedAt: "2026-10-01T00:00:00Z", status: "unverified" } },
    { ...product, id: "prd_000000000000000000000001", name: "\t=not a formula" },
    { ...product, id: "prd_000000000000000000000002", name: " -Budget label" },
    { ...product, id: "prd_000000000000000000000003", name: "-Local label" },
    { ...product, id: "prd_000000000000000000000004", name: "-42 products" },
    { ...product, id: "prd_000000000000000000000005", name: "-42.5" },
  ];
  const recipe = { id: "tofu-bowl", title: "Tofu bowl", url: "https://publisher.example/tofu",
    nutrition: { protein: 20, servingBasis: "1 serving", sourceNote: "Publisher estimate" } };
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/compare") {
      assert.equal(url.origin, "https://data.highsignal.app");
      const refs = JSON.parse(url.searchParams.get("records")!);
      assert.deepEqual(refs, [{ collection: "/food/products/", id: product.id }, { collection: "/food/recipes/", id: recipe.id }]);
      return Response.json({ columns: refs, unavailable: [] });
    }
    assert.equal(url.origin, sourceOrigin);
    if (url.pathname === prefix + "/products") {
      const page = Number(url.searchParams.get("page") ?? 1);
      const pageSize = Number(url.searchParams.get("pageSize") ?? 24);
      const query = url.searchParams.get("q")?.toLocaleLowerCase();
      const category = url.searchParams.get("category");
      const filteredProducts = exportProducts.filter((row) =>
        (!query || JSON.stringify(row).toLocaleLowerCase().includes(query)) &&
        (!category || row.category === category),
      );
      return upstream({
        products: filteredProducts.slice((page - 1) * pageSize, page * pageSize),
        pagination: { page, pageSize, total: filteredProducts.length, pages: Math.ceil(filteredProducts.length / pageSize) },
      });
    }
    if (url.pathname === prefix+"/products/"+product.id) return upstream(product);
    if (url.pathname === prefix + "/recipes") {
      if (url.searchParams.has("q")) {
        assert.deepEqual(Object.fromEntries(url.searchParams), { q: "tofu", dietary: "vegan", format: "meal", proteinSource: "soy-tofu-tvp", indiaFit: "easy", sort: "protein" });
      }
      return upstream({ recipes: [recipe], total: 1,
      collectionTotal: 1, collectedAt: "2026-11-12", nutritionAuthority: "publisher_stated_estimate",
      nutritionBasis: "per_stated_recipe_serving" });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServerForApp(APP_DEFINITIONS.techdata, { fetchImpl, readProcessEnvironment: false, techdataFoodSource: techdata });
  const client = new Client({ name: "food-contract-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    const exportDefinition = tools.find(({ name }) => name === "export_food_products");
    assert.equal(exportDefinition?.annotations?.readOnlyHint, true);
    assert.equal(exportDefinition?.annotations?.destructiveHint, false);
    const products = await client.callTool({ name: "search_food_products", arguments: { q: "lentil", limit: 1, offset: 0 } });
    const search = products.structuredContent as { ok?: boolean; total?: number; items?: Array<Record<string, unknown>> };
    assert.equal(search.ok, true);
    assert.equal(search.total, 1);
    if (techdata) assert.deepEqual(toolResultSchema.parse(products.structuredContent).sourceEvidence?.provenance, provenance);
    assert.equal((search.items?.[0]?.nutrition as { basis?: string }).basis, "per_100g");
    const exportTool = "export_food_products";
    assert.equal(APP_DEFINITIONS.techdata.tools[exportTool]?.inputSchema.page_size?.safeParse(25).success, false);
    assert.equal(APP_DEFINITIONS.techdata.operations.foodProductExport?.path({ q: "lentil powder", category: "protein_powder", page: 2, page_size: 1 }),
      "/api/products?q=lentil+powder&category=protein_powder&page=2&pageSize=1");
    const csvResponse = await client.callTool({ name: exportTool, arguments: { q: "lentil", category: "protein_powder", page_size: 1 } });
    const csv = toolResultSchema.parse(csvResponse.structuredContent);
    assert.equal(csv.ok, true);
    assert.equal(csv.item?.format, "csv");
    assert.equal(csv.item?.content,
      "name,brand,category,protein,calories,nutritionStatus\r\n\"'=Lentil, \"\"protein\"\"\nblend\",\"Brand, \"\"One\"\"\nLtd\",protein_powder,24.4 g / 100 g,,unverified\r\n");
    assert.equal((csv.sourceEvidence?.food as { note?: string }).note?.includes("Observation dates and per-record source evidence are available from get_food_product"), true);
    assert.equal((csv.sourceEvidence?.food as { page?: number }).page, 1);
    assert.equal(csv.provenance?.[0]?.url, sourceOrigin + prefix + "/products?q=lentil&category=protein_powder&page=1&pageSize=1");
    const jsonResponse = await client.callTool({ name: exportTool, arguments: { q: "lentil", category: "protein_powder", page_size: 1, format: "json" } });
    const json = toolResultSchema.parse(jsonResponse.structuredContent);
    const exportedJson = JSON.parse(String(json.item?.content)) as { meta: { sourceUrl: string; collectedAt: null }; rows: Array<Record<string, unknown>> };
    assert.equal(exportedJson.meta.sourceUrl, "https://food.significanthobbies.com");
    assert.equal(exportedJson.meta.collectedAt, null);
    assert.equal(exportedJson.rows[0]?.calories, null);
    assert.equal(exportedJson.rows[0]?.protein, "24.4 g / 100 g");
    const safetyResponse = await client.callTool({ name: exportTool, arguments: { page_size: 6 } });
    const safetyExport = toolResultSchema.parse(safetyResponse.structuredContent);
    const safetyCsv = String(safetyExport.item?.content);
    assert.match(safetyCsv, /'\t=not a formula/u);
    assert.match(safetyCsv, /' -Budget label/u);
    assert.match(safetyCsv, /'-Local label/u);
    assert.match(safetyCsv, /\r\n'-42 products,/u);
    assert.match(safetyCsv, /\r\n-42\.5,/u);
    const detail = await client.callTool({ name: "get_food_product", arguments: { id: product.id } });
    assert.equal((detail.structuredContent as { item?: { sourceRecords?: Array<{ sourceUrl: string }> } }).item?.sourceRecords?.[0]?.sourceUrl,
      "https://world.openfoodfacts.org/product/123");
    const recipes = await client.callTool({ name: "search_vegetarian_recipes", arguments: { q: "tofu", dietary: "vegan", format: "meal", proteinSource: "soy-tofu-tvp", indiaFit: "easy", sort: "protein", limit: 1 } });
    const recipeResult = recipes.structuredContent as { freshness?: string; items?: Array<Record<string, unknown>> };
    assert.equal(recipeResult.freshness, "2026-11-12");
    assert.equal((recipeResult.items?.[0]?.nutrition as { servingBasis?: string }).servingBasis, "1 serving");
    const recipeDetail = await client.callTool({ name: "get_vegetarian_recipe", arguments: { id: "tofu-bowl" } });
    assert.equal((recipeDetail.structuredContent as { item?: { url?: string } }).item?.url, "https://publisher.example/tofu");
    const refs = [{ collection: "/food/products/", id: product.id }, { collection: "/food/recipes/", id: recipe.id }];
    const compared = await client.callTool({ name: "compare_techdata_records", arguments: { records: refs } });
    assert.deepEqual(toolResultSchema.parse(compared.structuredContent).item?.columns, refs);
  } finally { await client.close(); await server.close(); }
}

test("TechData Food tools preserve the original Food API contract", () => checkFoodSource(false));
test("TechData Food tools read public envelopes, preserve evidence and send all source filters", () => checkFoodSource(true));

test("Food source staging preserves raw overrides and rejects malformed TechData responses", async () => {
  const saved = process.env.FOOD_API_URL;
  try {
    process.env.FOOD_API_URL = "https://food-override.example";
    const id = "prd_69de458df3a93c70d7da841d";
    for (const [options, expected, payload, error] of [
      [{}, "https://food-override.example/api/products/", { id }, false],
      [{ baseUrl: "https://programmatic.example" }, "https://programmatic.example/api/products/", { id }, false],
      [{ readProcessEnvironment: false }, "https://data.highsignal.app/api/food/products/", { id }, true],
      [{ readProcessEnvironment: false }, "https://data.highsignal.app/api/food/products/", { data: { id }, provenance: { source: " ", sourceUrl: "https://food.example" } }, true],
      [{ readProcessEnvironment: false }, "https://data.highsignal.app/api/food/products/", { data: { id }, provenance: { source: "Food", sourceUrl: "" } }, true],
      [{ readProcessEnvironment: false }, "https://data.highsignal.app/api/food/products/", { data: { id: "wrong" }, provenance: { source: "Food", sourceUrl: "https://food.example" } }, true],
    ] as const) {
      const server = buildServerForApp(APP_DEFINITIONS.techdata, {
        techdataFoodSource: true, ...options, fetchImpl: async input => {
          assert.equal(String(input), expected + id);
          return Response.json(payload);
        },
      });
      const [a,b] = InMemoryTransport.createLinkedPair();
      const client = new Client({name:"food-source",version:"1"});
      await Promise.all([server.connect(a),client.connect(b)]);
      try {
        const result = toolResultSchema.parse((await client.callTool({name:"get_food_product",arguments:{id}})).structuredContent);
        assert.equal(result.ok, !error);
        if(error) assert.equal(result.error?.code,"invalid_upstream_response");
      } finally { await client.close(); await server.close(); }
    }
  } finally {
    if(saved === undefined) delete process.env.FOOD_API_URL;
    else process.env.FOOD_API_URL = saved;
  }
});
