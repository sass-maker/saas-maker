import assert from "node:assert/strict";
import test from "node:test";

import type {
  AppHealthClient,
  AppHealthClientOptions,
  EventInput,
  LogInput,
} from "@saas-maker/app-health";

import {
  appHealthRoute,
  createConnectionsAppHealthClient,
  monitorAppHealthRequest,
} from "../app-health.js";
import type { HostedWorkerEnv } from "../oauth.js";
import worker from "../worker-entry.js";
import { techDataEventForTool } from "../techdata-usage.js";

const baseEnv = {
  AUTH0_ISSUER: "https://fleet-test.us.auth0.com/",
  AUTH0_OWNER_USER_ID: "google-oauth2|owner123456",
} as HostedWorkerEnv;

test("TechData collection tools map to distinct bounded usage events", () => {
  assert.equal(techDataEventForTool("search_public_papers"), "papers.search_succeeded");
  assert.equal(techDataEventForTool("list_ranked_public_papers"), "papers.ranking_read_succeeded");
  assert.equal(techDataEventForTool("get_product_hunt_product"), "product_hunt.published_product_lookup_succeeded");
  assert.equal(techDataEventForTool("browse_product_hunt_catalog"), "product_hunt.catalog_browse_succeeded");
  assert.equal(techDataEventForTool("search_full_product_hunt"), "product_hunt.indexed_search_succeeded");
  assert.equal(techDataEventForTool("get_full_product_hunt_record"), "product_hunt.indexed_product_lookup_succeeded");
  assert.equal(techDataEventForTool("export_full_product_hunt_page"), "product_hunt.indexed_export_page_succeeded");
  assert.equal(techDataEventForTool("export_food_products"), "food.products_export_succeeded");
  assert.equal(techDataEventForTool("get_public_paper"), "papers.lookup_succeeded");
  assert.equal(techDataEventForTool("search_paper_reading_paths"), "papers.reading_paths_search_succeeded");
  assert.equal(techDataEventForTool("get_paper_reading_path"), "papers.reading_path_lookup_succeeded");
  assert.equal(techDataEventForTool("search_top_cited_works"), "papers.cited_works_search_succeeded");
  assert.equal(techDataEventForTool("search_top_research_authors"), "papers.authors_search_succeeded");
  assert.equal(techDataEventForTool("search_podcast_claims"), "podcasts.claims_search_succeeded");
  assert.equal(techDataEventForTool("get_podcast_claim"), "podcasts.claim_lookup_succeeded");
  assert.equal(techDataEventForTool("get_podcast_collection_stats"), "podcasts.collection_stats_read_succeeded");
  assert.equal(techDataEventForTool("search_nomad_places"), "nomad.places_search_succeeded");
  assert.equal(techDataEventForTool("compare_nomad_places"), "nomad.comparison_succeeded");
  assert.equal(techDataEventForTool("get_podcast_episode"), "podcasts.episode_lookup_succeeded");
  assert.equal(techDataEventForTool("get_podcast_person"), "podcasts.person_lookup_succeeded");
  assert.equal(techDataEventForTool("unknown_tool"), undefined);
});

function clientSpy(options: { rejectFlush?: boolean } = {}) {
  const events: EventInput[] = [];
  const logs: Array<{ event: string; input?: LogInput }> = [];
  let flushes = 0;
  const client: AppHealthClient = {
    record: (event) => events.push(event),
    log: (event, input) => { logs.push({ event, ...(input ? { input } : {}) }); },
    flush: async () => {
      flushes++;
      if (options.rejectFlush) throw new Error("collector unavailable");
    },
    close: async () => {},
    diagnostics: () => ({
      queued: 0,
      sentBatches: 0,
      sentEvents: 0,
      failedBatches: 0,
      retriedBatches: 0,
      droppedInvalid: 0,
      droppedOverflow: 0,
      droppedDelivery: 0,
      lastSendError: null,
    }),
  };
  return { client, events, logs, get flushes() { return flushes; } };
}

test("App Health route identity comes only from fixed gateway routes", () => {
  assert.equal(
    appHealthRoute(new Request("https://calorie-mcp.significanthobbies.com/calorie/mcp?token=secret")),
    "/calorie/mcp",
  );
  assert.equal(
    appHealthRoute(new Request("https://calorie-mcp.significanthobbies.com/.well-known/oauth-protected-resource/calorie/mcp")),
    "/.well-known/oauth-protected-resource/calorie/mcp",
  );
  assert.equal(
    appHealthRoute(new Request("https://calorie-mcp.significanthobbies.com/.well-known/openai-apps-challenge")),
    "/.well-known/openai-apps-challenge",
  );
  assert.equal(
    appHealthRoute(new Request("https://calorie-mcp.significanthobbies.com/private/user-123?token=secret")),
    undefined,
  );
  assert.equal(
    appHealthRoute(new Request("https://wrong.example/calorie/mcp")),
    undefined,
  );
});

test("App Health stays inert without a private ingest key", () => {
  assert.equal(createConnectionsAppHealthClient(baseEnv), null);
  assert.equal(
    createConnectionsAppHealthClient({ ...baseEnv, APP_HEALTH_INGEST_KEY: "  " }),
    null,
  );
});

test("monitor records an allowlisted route without request values", async () => {
  const { client, events, logs } = clientSpy();
  const waits: Promise<unknown>[] = [];
  const request = new Request(
    "https://calorie-mcp.significanthobbies.com/calorie/mcp?token=secret",
    { method: "POST", headers: { Authorization: "Bearer private" } },
  );

  const response = await monitorAppHealthRequest(
    request,
    { ...baseEnv, APP_HEALTH_STAGE_SAMPLE_RATE: "1" },
    { waitUntil: (promise) => waits.push(promise) },
    async () => Response.json({ ok: true }, { status: 202 }),
    () => client,
  );
  await Promise.all(waits);

  assert.equal(response.status, 202);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.method, "POST");
  assert.equal(events[0]?.route, "/calorie/mcp");
  assert.equal(events[0]?.status_code, 202);
  assert.doesNotMatch(JSON.stringify(events), /secret|private/u);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.input?.props?.cold, 1);
});

test("TechData request monitoring uses its own scope without a second batch", async () => {
  const settings = {
    ...baseEnv,
    APP_HEALTH_INGEST_KEY: "gateway-fixture-key",
    APP_HEALTH_ENVIRONMENT: "production",
    APP_HEALTH_TECHDATA_INGEST_KEY: "techdata-fixture-key",
    APP_HEALTH_TECHDATA_ENVIRONMENT_ID: "techdata-mcp-fixture",
    APP_HEALTH_STAGE_SAMPLE_RATE: "0",
  };
  const techDataUrl = "https://mcp.highsignal.app/techdata/mcp";
  const cases = [
    { url: techDataUrl, env: settings, scope: ["techdata-fixture-key", undefined] },
    { url: techDataUrl, env: { ...settings, APP_HEALTH_TECHDATA_ENVIRONMENT_ID: " " }, scope: ["gateway-fixture-key", "production"] },
    { url: techDataUrl, env: { ...settings, APP_HEALTH_TECHDATA_INGEST_KEY: " " }, scope: ["gateway-fixture-key", "production"] },
    { url: "https://mcp.highsignal.app/high-signal/mcp", env: settings, scope: ["gateway-fixture-key", "production"] },
    { url: "https://wrong.example/techdata/mcp", env: settings, scope: null },
  ];
  for (const { url, env, scope } of cases) {
    const spy = clientSpy();
    const destinations: Array<readonly unknown[]> = [];
    const waits: Promise<unknown>[] = [];
    const response = await monitorAppHealthRequest(
      new Request(url, { method: "POST" }),
      env,
      { waitUntil: (promise) => waits.push(promise) },
      async () => new Response("fixture response", { status: 202 }),
      (selected) => {
        destinations.push([selected.APP_HEALTH_INGEST_KEY, selected.APP_HEALTH_ENVIRONMENT]);
        return spy.client;
      },
    );
    await Promise.all(waits);
    assert.equal(response.status, 202);
    assert.equal(await response.text(), "fixture response");
    assert.deepEqual(destinations, scope ? [scope] : []);
    assert.equal(spy.events.length, scope ? 1 : 0);
    assert.equal(spy.flushes, scope ? 1 : 0);
  }
});

test("stage log has only bounded schema props and shares the record flush", async () => {
  const spy = clientSpy();
  const waits: Promise<unknown>[] = [];
  const request = new Request("https://mcp.example/calorie/mcp?token=secret");
  Object.defineProperty(request, "cf", { value: { colo: "SIN" } });
  const response = await monitorAppHealthRequest(
    request,
    { ...baseEnv, APP_HEALTH_STAGE_SAMPLE_RATE: "1", APP_HEALTH_RELEASE: "test.1" },
    { waitUntil: (promise) => waits.push(promise) },
    async (stages) => {
      stages.auth_ms = 2.4;
      stages.upstream_ms = 7.6;
      return new Response("same body", { status: 202, headers: { "Cache-Control": "no-store" } });
    },
    () => spy.client,
  );
  await Promise.all(waits);
  assert.equal(spy.logs.length, 1);
  const log = spy.logs[0]!;
  assert.equal(log.event, "api.stage_timing");
  assert.equal(log.input?.level, "debug");
  const props = log.input!.props!;
  assert.deepEqual(props, {
    route: "/calorie/mcp", status: 202, total_ms: props.total_ms,
    edge_cache: "NONE", inner_cache: "NONE", colo: "SIN", cold: 0,
    release: "test.1", auth_ms: 2, upstream_ms: 8,
  });
  assert.equal(typeof props.total_ms, "number");
  assert.ok(Number(props.total_ms) >= 0 && Number(props.total_ms) <= 600_000);
  assert.equal(response.headers.get("server-timing"), `total;dur=${props.total_ms}, auth;dur=2, upstream;dur=8`);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.text(), "same body");
  assert.equal(spy.events.length, 1);
  assert.equal(spy.flushes, 1);
  assert.equal(waits.length, 1);
});

test("stage sampling honors 0 and 1 and defaults missing or invalid rates to 0.1", async (t) => {
  let random = 0.05;
  t.mock.method(Math, "random", () => random);
  for (const rate of ["0", "1", undefined, "garbage", "-1", "1.1", "", "Infinity"]) {
    for (const value of [0.05, 0.1]) {
      random = value;
      const spy = clientSpy();
      const request = new Request("https://mcp.example/starboard/mcp");
      Object.defineProperty(request, "cf", { value: { colo: "bad-colo" } });
      const response = await monitorAppHealthRequest(
        request,
        { ...baseEnv, ...(rate !== undefined ? { APP_HEALTH_STAGE_SAMPLE_RATE: rate } : {}), APP_HEALTH_RELEASE: "invalid release" },
        undefined,
        async () => new Response("ok"),
        () => spy.client,
      );
      const expected = rate === "0" ? 0 : rate === "1" || value < 0.1 ? 1 : 0;
      assert.equal(spy.logs.length, expected, `${rate} / ${value}`);
      if (expected) {
        const props = spy.logs[0]!.input!.props!;
        assert.equal(props.colo, "unknown");
        for (const name of ["release", "auth_ms", "upstream_ms"]) assert.equal(name in props, false);
      }
      assert.match(response.headers.get("server-timing")!, /^total;dur=\d+$/);
    }
  }
});

test("stage logging failures preserve the response and still flush records", async () => {
  const spy = clientSpy();
  spy.client.log = () => { throw new Error("log unavailable"); };
  const response = await monitorAppHealthRequest(
    new Request("https://mcp.example/starboard/mcp"),
    { ...baseEnv, APP_HEALTH_STAGE_SAMPLE_RATE: "1" },
    undefined,
    async () => new Response("ok", { status: 201 }),
    () => spy.client,
  );
  assert.equal(response.status, 201);
  assert.equal(await response.text(), "ok");
  assert.equal(spy.events.length, 1);
  assert.equal(spy.flushes, 1);
});

test("worker measures OAuth and upstream only when they run and excludes other routes", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json([{ paper_id: "one" }]));
  const upstream = await worker.fetch(new Request("https://mcp.example/research-papers/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "list_hot_papers", arguments: { limit: 1, offset: 0 },
    } }),
  }), baseEnv);
  assert.equal(upstream.status, 200);
  assert.match(upstream.headers.get("server-timing")!, /^total;dur=\d+, upstream;dur=\d+$/);
  const auth = await worker.fetch(new Request("https://mcp.example/calorie/mcp"), baseEnv);
  assert.match(auth.headers.get("server-timing")!, /^total;dur=\d+, auth;dur=\d+$/);
  for (const path of ["/", "/.well-known/oauth-protected-resource/calorie/mcp", "/unknown/mcp"]) {
    const response = await worker.fetch(new Request(`https://mcp.example${path}`), baseEnv);
    assert.equal(response.headers.has("server-timing"), false, path);
  }
});

test("successful TechData tools emit named App Health events while errors and QA calls do not", async (t) => {
  const productBatches: unknown[] = [];
  const requestBatches: Array<{ authorization: string | null; body: unknown }> = [];
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  const upstream = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "ingest.sassmaker.com") {
      if (url.pathname === "/v1/product-events") {
        productBatches.push(JSON.parse(String(init?.body)));
        assert.equal(init?.redirect, "error");
        assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-techdata-ingest-key");
        if (productBatches.length === 3) return new Response(null, { status: 503 });
        if (productBatches.length === 4) throw new Error("synthetic credential-bearing transport error");
        return Response.json({ accepted: productBatches.length === 2 ? 0 : 1, duplicates: 0 }, { status: 202 });
      }
      if (url.pathname === "/v1/ingest") {
        requestBatches.push({
          authorization: new Headers(init?.headers).get("Authorization"),
          body: JSON.parse(String(init?.body)),
        });
      }
      return Response.json({ accepted: 1 }, { status: 202 });
    }
    if (url.searchParams.get("q") === "failed-query") return new Response("Unavailable", { status: 503 });
    if (url.pathname === "/api/search") return Response.json({ hits: [{ id: "search-result-id" }] });
    if (url.pathname === "/api/collections") return Response.json({ collections: [{ id: "food" }] });
    return Response.json({
      products: [{ id: "food-result-id" }],
      pagination: { page: 1, pageSize: 20, total: 1, pages: 1 },
    });
  });
  const waits: Promise<unknown>[] = [];
  const techDataScope = {
    APP_HEALTH_TECHDATA_INGEST_KEY: "test-techdata-ingest-key",
    APP_HEALTH_TECHDATA_ENVIRONMENT_ID: "env-techdata-test",
  };
  const callTool = async (
    q: string, qa: boolean, scope: Partial<typeof techDataScope> = techDataScope,
    name = "search_food_products",
    argumentsOverride?: Record<string, unknown>,
  ) => {
    const response = await worker.fetch(
      new Request("https://mcp.highsignal.app/techdata/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(qa ? { "X-Fleet-QA": "1" } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: {
            name,
            arguments: argumentsOverride ?? (name === "list_techdata_collections" ? {} : { q }),
          },
        }),
      }),
      {
        ...baseEnv,
        APP_HEALTH_INGEST_KEY: "test-gateway-ingest-key",
        APP_HEALTH_STAGE_SAMPLE_RATE: "0",
        ...scope,
      },
      { waitUntil: (promise) => { waits.push(promise); } },
    );
    assert.equal(response.status, 200);
    return (await response.json() as { result: { structuredContent: { ok: boolean } } }).result.structuredContent.ok;
  };

  assert.equal(await callTool("sample-query", false), true);
  await Promise.all(waits);
  assert.deepEqual(warnings, []);
  assert.equal(requestBatches.length, 1);
  assert.equal(requestBatches[0]?.authorization, "Bearer test-techdata-ingest-key");
  const requestBatch = requestBatches[0]?.body as { events: EventInput[] };
  assert.equal(Object.hasOwn(requestBatch, "environment"), false);
  assert.equal(requestBatch.events.length, 1);
  assert.equal(requestBatch.events[0]?.route, "/techdata/mcp");
  assert.doesNotMatch(JSON.stringify(requestBatch), /sample-query|food-result-id/u);
  assert.equal(await callTool("same-query-from-monitor", true), true);
  assert.equal(await callTool("generic-gateway-key-only", false, {}), true);
  assert.equal(await callTool("missing-product-environment", false, {
    APP_HEALTH_TECHDATA_INGEST_KEY: techDataScope.APP_HEALTH_TECHDATA_INGEST_KEY,
  }), true);
  assert.equal(await callTool("missing-product-key", false, {
    APP_HEALTH_TECHDATA_ENVIRONMENT_ID: techDataScope.APP_HEALTH_TECHDATA_ENVIRONMENT_ID,
  }), true);
  assert.equal(await callTool("failed-query", false), false);
  assert.equal(await callTool("collector-receipt-incomplete", false), true);
  await Promise.all(waits);
  assert.equal(await callTool("collector-rejected", false), true);
  await Promise.all(waits);
  assert.equal(await callTool("collector-threw", false), true);
  await Promise.all(waits);
  assert.ok(upstream.mock.callCount() >= 3);
  assert.equal(productBatches.length, 4);
  assert.deepEqual(warnings, [
    ["TechData usage received an incomplete App Health receipt"],
    ["TechData usage rejected by App Health", 503],
    ["TechData usage delivery to App Health failed"],
  ]);
  const batch = productBatches[0] as {
    batch_id: string; schema_version: number; environment_id: string;
    events: Array<Record<string, unknown>>;
  };
  assert.equal(batch.schema_version, 1);
  assert.equal(batch.environment_id, "env-techdata-test");
  assert.match(batch.batch_id, /^[\da-f-]{36}$/u);
  assert.equal(batch.events.length, 1);
  const { event_id, occurred_at, ...fields } = batch.events[0]!;
  assert.match(String(event_id), /^[\da-f-]{36}$/u);
  assert.ok(Number.isSafeInteger(occurred_at));
  assert.deepEqual(fields, {
    schemaVersion: "app-health.product-event.v1",
    channel: "server",
    type: "event",
    path: "/techdata/mcp",
    name: "food.products_search_succeeded",
  });
  assert.doesNotMatch(JSON.stringify(batch), /sample-query|food-result-id|ingest-key/u);

  assert.equal(await callTool("search-query", false, techDataScope, "search_techdata"), true);
  assert.equal(await callTool("", false, techDataScope, "list_techdata_collections"), true);
  assert.equal(await callTool("qa-search", true, techDataScope, "search_techdata"), true);
  await Promise.all(waits);
  const discoveryBatches = productBatches.slice(4) as Array<typeof batch>;
  assert.deepEqual(discoveryBatches.flatMap(({ events }) => events.map(({ name }) => name)), [
    "techdata.search_succeeded", "techdata.collections_list_succeeded",
  ]);
  assert.doesNotMatch(JSON.stringify(discoveryBatches), /search-query|search-result-id|qa-search|ingest-key/u);

  assert.equal(await callTool("", false, techDataScope, "export_food_products", { page_size: 20 }), true);
  await Promise.all(waits);
  assert.equal(await callTool("", true, techDataScope, "export_food_products", { page_size: 20 }), true);
  await Promise.all(waits);
  const exportBatches = productBatches.slice(6) as Array<typeof batch>;
  assert.deepEqual(exportBatches.flatMap(({ events }) => events.map(({ name }) => name)), [
    "food.products_export_succeeded",
  ]);
});

test("unknown paths emit nothing and collector failure preserves the response", async () => {
  const unknown = clientSpy();
  const unknownResponse = await monitorAppHealthRequest(
    new Request("https://calorie-mcp.significanthobbies.com/private/user-123"),
    baseEnv,
    undefined,
    async () => new Response("not found", { status: 404 }),
    () => unknown.client,
  );
  assert.equal(unknownResponse.status, 404);
  assert.equal(unknown.events.length, 0);

  const failed = clientSpy({ rejectFlush: true });
  const waits: Promise<unknown>[] = [];
  const failureResponse = await monitorAppHealthRequest(
    new Request("https://mcp.example/health"),
    baseEnv,
    { waitUntil: (promise) => waits.push(promise) },
    async () => new Response("unavailable", { status: 503 }),
    () => failed.client,
  );
  await Promise.all(waits);
  assert.equal(failureResponse.status, 503);
  assert.equal(await failureResponse.text(), "unavailable");
  assert.equal(failed.events[0]?.route, "/health");
  assert.equal(failed.events[0]?.status_code, 503);
});

test("published client sends one accepted bounded batch", async () => {
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const collector: NonNullable<AppHealthClientOptions["fetch"]> = async (input, init) => {
    requests.push({ input, ...(init ? { init } : {}) });
    return new Response(null, { status: 202 });
  };
  const env = {
    ...baseEnv,
    APP_HEALTH_INGEST_KEY: "synthetic-test-key",
    APP_HEALTH_ENVIRONMENT: "local",
    APP_HEALTH_RELEASE: "connections-test",
  };
  const client = createConnectionsAppHealthClient(env, collector);
  assert.ok(client);
  client.record({ method: "GET", route: "/health", status_code: 200, duration_ms: 1 });
  await client.flush();

  assert.equal(requests.length, 1);
  assert.equal(String(requests[0]?.input), "https://ingest.sassmaker.com/v1/ingest");
  const batch = JSON.parse(String(requests[0]?.init?.body)) as {
    environment?: string;
    events: EventInput[];
  };
  assert.equal(batch.environment, "local");
  assert.equal(batch.events[0]?.route, "/health");
  assert.equal(batch.events[0]?.release, "connections-test");
});
