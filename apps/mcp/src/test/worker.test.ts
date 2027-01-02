import { presentTools, resolveMessage, visibleCall } from "../tool-views.js";
import { hostedViews } from "../hosted-views.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { readFile } from "node:fs/promises";

import { HOSTED_ROUTES, oauthResource, routeForActivation, type HostedRouteDefinition } from "../hosted.js";
import type { HostedWorkerEnv, OAuthGrantProps } from "../oauth.js";
import worker from "../worker-entry.js";
import { handleHostedRequest as handleProductionRequest } from "../worker.js";

const handleHostedRequest: typeof handleProductionRequest = (request, fetchImpl, authorization, browserTracker, activation) =>
  handleProductionRequest(request, fetchImpl, authorization, browserTracker, activation ?? { writeProducts: ["anchor", "anime-list"] });

const protocolVersion = "2025-11-25";

test("landing enables browser vitals and supplies an empty data favicon", async () => {
  const response = await handleHostedRequest(
    new Request("https://mcp.example/"), routeFetch, undefined, { key: "browser-test-key" },
  );
  const html = await response.text();
  assert.match(html, /<script defer src="https:\/\/health\.sassmaker\.com\/tracker\.js"[^>]* data-vitals><\/script>/u);
  assert.match(html, /<link rel="icon" href="data:,">/u);
  assert.match(response.headers.get("Content-Security-Policy") ?? "", /script-src 'self' https:\/\/health\.sassmaker\.com;/u);
  assert.match(response.headers.get("Content-Security-Policy") ?? "", /connect-src https:\/\/sassmaker\.com https:\/\/api\.sassmaker\.com https:\/\/ingest\.sassmaker\.com;/u);
});

function requestFor(
  path: string,
  body: unknown,
  options: {
    authorization?: string | undefined;
    origin?: string | undefined;
    protocol?: string | undefined;
  } = {},
): Request {
  const headers = new Headers({
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
    "Mcp-Protocol-Version": options.protocol ?? protocolVersion,
  });
  if (options.authorization) headers.set("Authorization", options.authorization);
  if (options.origin) headers.set("Origin", options.origin);
  return new Request(`https://mcp.example${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function initializeRequest(id = 1): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "worker-test", version: "1.0.0" },
    },
  };
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

function upstreamToken(route: HostedRouteDefinition): string {
  if (route.id === "setline") return "setline_read_worker-secret";
  return `${route.id.replaceAll("-", "")}Header.oauthPayload.oauthSignature`;
}

function authorizationFor(path: string, overrides: Partial<OAuthGrantProps> = {}) {
  const route = HOSTED_ROUTES[path]!;
  assert.equal(route.audience, "personal");
  return {
    grant: {
      subject: "google-oauth2|owner-subject",
      product: route.id,
      resource: oauthResource(route, `https://mcp.example${path}`),
      scope: route.scope!,
      ...overrides,
    },
    upstreamToken: upstreamToken(route),
  };
}

const initialAssessmentFixture = {
  version: "1",
  title: "Initial engineering assessment",
  checks: [{
    topic: "Idempotency",
    areaId: "distributed-systems",
    subject: { conceptId: "idempotency" },
    question: "How would you check whether two retries caused the same operation twice?",
    assessedLevel: null,
    category: "unassessed",
  }],
};

async function nativeMcpResponse(
  request: Request,
  serverName = "anime-list-by-significant-hobbies",
): Promise<Response> {
  const message = await request.clone().json() as { id?: number; method?: string; params?: { name?: string } };
  if (message.method === "initialize") {
    return Response.json({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: serverName, version: "1.0.0" },
      },
    });
  }
  if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
  if (message.method === "tools/call") {
    const isInitialAssessment = serverName === "swe-interview-prep-learning"
      && message.params?.name === "get_initial_assessment_plan";
    return Response.json({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        structuredContent: isInitialAssessment
          ? initialAssessmentFixture
          : { schemaVersion: "1", ok: true, tool: message.params?.name, items: [{ mal_id: 1 }] },
      },
    });
  }
  const publicTools = [
    "search_anime", "search_manga", "get_anime_detail", "get_manga_detail",
    "get_anime_stats", "get_manga_stats", "get_catalog_updates", "get_random_anime",
  ];
  const personalTools = [
    "get_watchlist", "get_watchlist_entry", "list_watchlist_tags", "get_watchlist_stats",
    "get_schedule_items", "get_schedule_timeline",
  ];
  return Response.json({
    jsonrpc: "2.0",
    id: message.id,
    result: {
      tools: [...publicTools, ...personalTools].map((name) => ({
          name,
          description: "Read Anime List data.",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true, destructiveHint: false },
        })),
    },
  });
}

const routeFetch: typeof fetch = async (input, init) => {
  const request = input instanceof Request ? input : new Request(input, init);
  if (request.url === "https://anchor-icloud-mcp.sarthakagrawal927.workers.dev/mcp") {
    const message = await request.clone().json() as { id: number; method: string };
    if (message.method !== "tools/list") return nativeMcpResponse(request, "anchor-by-significant-hobbies");
    const route = HOSTED_ROUTES["/anchor/mcp"]!;
    return Response.json({ jsonrpc: "2.0", id: message.id, result: {
      tools: Object.keys(route.toolScopes!).map(name => ({
        name,
        description: `Native description for ${name}.`,
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      })),
    } });
  }
  if (request.url === "https://anime.significanthobbies.com/api/mcp") {
    return nativeMcpResponse(request);
  }
  if (request.url === "https://calorie-icloud-mcp.sarthakagrawal927.workers.dev/mcp") {
    const message = await request.clone().json() as { id: number; method: string };
    if (message.method !== "tools/list") return nativeMcpResponse(request, "calorie-by-significant-hobbies");
    const route = HOSTED_ROUTES["/calorie/mcp"]!;
    return Response.json({ jsonrpc: "2.0", id: message.id, result: {
      tools: Object.entries(route.toolScopes!).map(([name, scopes]) => ({
        name,
        description: `Native description for ${name}.`,
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: !scopes.includes(route.writeScope!), destructiveHint: false },
      })),
    } });
  }
  if (request.url === "https://learn.significanthobbies.com/api/mcp") {
    const message = await request.clone().json() as { id: number; method: string };
    if (message.method !== "tools/list") return nativeMcpResponse(request, "swe-interview-prep-learning");
    const route = HOSTED_ROUTES["/swe-interview-prep/mcp"]!;
    const productNativeReadTools = [
      "get_software_wars_status", "get_software_wars_leaderboard", "browse_scale_toolkit", "get_initial_assessment_plan",
    ];
    return Response.json({ jsonrpc: "2.0", id: message.id, result: {
      tools: [
        ...Object.entries(route.toolScopes!).filter(([name]) => !productNativeReadTools.includes(name)).map(([name, scopes]) => ({
          name,
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: !scopes.includes(route.writeScope!), destructiveHint: name === "delete_learning_record" },
        })),
        ...productNativeReadTools.map((name) => ({
        name,
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
        })),
      ],
    } });
  }
  if (request.url === "https://personal-platform.sarthakagrawal927.workers.dev/mcp") {
    return nativeMcpResponse(request, "significant-hobbies-personal-apps");
  }
  if (request.url === "https://learn.significanthobbies.com/api/mcp/daily") {
    return Response.json({ priority: { kind: "retention", concept: { id: "load-balancing" } } });
  }
  if (request.url === "https://learn.significanthobbies.com/api/mcp/progress") {
    return Response.json({ progress: { concepts: { mastered: 3 } } });
  }
  return Response.json({ items: [] });
};

test("hosted route registry is fixed and public Research Papers exposes only exports", () => {
  assert.deepEqual(Object.keys(HOSTED_ROUTES), [
    "/anchor/mcp",
    "/calorie/mcp",
    "/setline/mcp",
    "/personal-apps/mcp",
    "/anime-list/mcp",
    "/anime-list-public/mcp",
    "/starboard/mcp",
    "/high-signal/mcp",
    "/techdata/mcp",
    "/significant-hobbies/mcp",
    "/paths/mcp",
    "/research-papers/mcp",
    "/swe-interview-prep/mcp",
    "/saas-maker/mcp",
    "/drank/mcp",
  ]);
  assert.equal(HOSTED_ROUTES["/techdata/mcp"]!.publicMonitor, true);
  const papers = HOSTED_ROUTES["/research-papers/mcp"]!;
  assert.equal(papers.kind, "adapter");
  if (papers.kind !== "adapter") throw new Error("expected adapter route");
  assert.deepEqual(Object.keys(papers.app.tools), [
    "list_hot_papers",
    "list_sleepers",
    "get_reading_path",
  ]);
  assert.deepEqual(Object.keys(papers.app.operations), ["hot", "sleepers", "path"]);
});

for (const [path, route] of Object.entries(HOSTED_ROUTES)) {
  test(`${path} initializes with only its product identity`, async () => {
    const authorization = route.audience === "personal" ? authorizationFor(path) : undefined;
    const response = await handleHostedRequest(
      requestFor(path, initializeRequest()),
      routeFetch,
      authorization,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const payload = await json(response);
    const result = payload.result as Record<string, unknown>;
    const serverInfo = result.serverInfo as Record<string, unknown>;
    const enabled = routeForActivation(route, ["anchor", "anime-list"]);
    const expectedName = enabled.kind === "adapter" ? enabled.app.serverName : enabled.serverName;
    assert.equal(serverInfo.name, expectedName);
    assert.equal(JSON.stringify(payload).includes("worker-secret"), false);
  });

  test(`${path} advertises its exact tool security scheme`, async () => {
    const authorization = route.audience === "personal" ? authorizationFor(path) : undefined;
    const response = await handleHostedRequest(
      requestFor(path, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      routeFetch,
      authorization,
    );
    assert.equal(response.status, 200);
    const payload = await json(response);
    const result = payload.result as Record<string, unknown>;
    const tools = result.tools as Array<Record<string, unknown>>;
    assert.ok(tools.length > 0);
    for (const tool of tools) {
      const annotations = tool.annotations as Record<string, unknown>;
      const requiredScopes = route.toolScopes?.[String(tool.name)] ?? [route.scope];
      const writes = route.writeScope !== undefined && requiredScopes.includes(route.writeScope);
      assert.equal(annotations.readOnlyHint, !writes);
      assert.equal(annotations.destructiveHint, tool.name === "anchor_delete_record");
      const expected = route.audience === "personal"
        ? [{ type: "oauth2", scopes: requiredScopes }]
        : [{ type: "noauth" }];
      assert.deepEqual(tool.securitySchemes, expected);
      assert.deepEqual((tool._meta as Record<string, unknown>).securitySchemes, expected);
    }
  });
}

test("the retired Reader MCP route returns 404", async () => {
  const noUpstream: typeof fetch = async () => { throw new Error("Retired routes must not reach upstream"); };
  for (const hostname of ["mcp.significanthobbies.com", "reader-mcp.significanthobbies.com"]) {
    const endpoint = new Request("https://" + hostname + "/reader/mcp", requestFor("/reader/mcp", initializeRequest()));
    const mcp = await handleHostedRequest(endpoint, noUpstream);
    assert.equal(mcp.status, 404, hostname);
  }
});

test("private routes reject direct product PATs and emit an OAuth challenge", async () => {
  let called = false;
  const response = await handleHostedRequest(
    requestFor("/calorie/mcp", initializeRequest(), { authorization: "Bearer calorie_read_direct-pat" }),
    async () => {
      called = true;
      return Response.json({ items: [] });
    },
  );
  assert.equal(response.status, 401);
  assert.equal(called, false);
  const challenge = response.headers.get("www-authenticate") ?? "";
  assert.match(challenge, /oauth-protected-resource\/calorie\/mcp/u);
  assert.match(challenge, /scope="calorie\.read"/u);
  assert.equal(challenge.includes("calorie_read_direct-pat"), false);
});

test("OAuth grants are bound to one exact product, scope, and resource", async () => {
  const wrongProduct = await handleHostedRequest(
    requestFor("/calorie/mcp", initializeRequest()),
    routeFetch,
    authorizationFor("/calorie/mcp", { product: "anime-list" }),
  );
  const wrongScope = await handleHostedRequest(
    requestFor("/calorie/mcp", initializeRequest()),
    routeFetch,
    authorizationFor("/calorie/mcp", { scope: "anime-list.read" }),
  );
  const wrongResource = await handleHostedRequest(
    requestFor("/calorie/mcp", initializeRequest()),
    routeFetch,
    authorizationFor("/calorie/mcp", { resource: "https://mcp.example/anime-list/mcp" }),
  );
  assert.deepEqual([wrongProduct.status, wrongScope.status, wrongResource.status], [401, 401, 401]);
});

test("an unavailable owner-token product credential fails closed before upstream", async () => {
  let called = false;
  const response = await handleHostedRequest(
    requestFor("/setline/mcp", initializeRequest()),
    async () => {
      called = true;
      return Response.json({ items: [] });
    },
    { ...authorizationFor("/setline/mcp"), upstreamToken: undefined },
  );

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("retry-after"), "300");
  assert.equal(called, false);
  assert.match(JSON.stringify(await json(response)), /temporarily unavailable/u);
});

test("private OAuth tokens remain isolated across concurrent product calls", async () => {
  const seen: Array<{ authorization: string | null; hostname: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const hostname = new URL(request.url).hostname;
    seen.push({ authorization: request.headers.get("authorization"), hostname });
    await Promise.resolve();
    if (hostname === "anime.significanthobbies.com") {
      const { id } = await request.json() as { id: number };
      return Response.json({
        jsonrpc: "2.0", id,
        result: { structuredContent: { items: [{ title: "anime-result" }] } },
      });
    }
    assert.equal(hostname, "calorie-icloud-mcp.sarthakagrawal927.workers.dev");
    const { id } = await request.json() as { id: number };
    return Response.json({
      jsonrpc: "2.0", id,
      result: { structuredContent: { items: [{ title: "calorie-result" }] } },
    });
  };

  const caloriePath = "/calorie/mcp";
  const animePath = "/anime-list/mcp";
  const [calorie, anime] = await Promise.all([
    handleHostedRequest(requestFor(caloriePath, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "search_saved_foods", arguments: { limit: 1 } },
    }, { authorization: "Bearer client-calorie" }), fetchImpl, authorizationFor(caloriePath)),
    handleHostedRequest(requestFor(animePath, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "get_watchlist", arguments: { limit: 1 } },
    }, { authorization: "Bearer client-anime" }), fetchImpl, authorizationFor(animePath)),
  ]);
  assert.equal(calorie.status, 200);
  assert.equal(anime.status, 200);
  assert.deepEqual(new Map(seen.map(({ hostname, authorization }) => [hostname, authorization])), new Map([
    ["calorie-icloud-mcp.sarthakagrawal927.workers.dev", "Bearer calorieHeader.oauthPayload.oauthSignature"],
    ["anime.significanthobbies.com", "Bearer animelistHeader.oauthPayload.oauthSignature"],
  ]));
  assert.equal(seen.length, 2);
  const [calorieBody, animeBody] = await Promise.all([calorie.text(), anime.text()]);
  assert.match(calorieBody, /calorie-result/u);
  assert.doesNotMatch(calorieBody, /anime-result|oauthPayload|client-calorie/u);
  assert.match(animeBody, /anime-result/u);
  assert.doesNotMatch(animeBody, /calorie-result|oauthPayload|client-anime/u);
});

test("SWE Interview Prep proxies its native learning server and gates writes on activation", async () => {
  const path = "/swe-interview-prep/mcp";
  const route = HOSTED_ROUTES[path]!;
  const seen: Array<{ authorization: string | null; tool: string | undefined; url: string }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const message = await request.clone().json() as { params?: { name?: string } };
    seen.push({ authorization: request.headers.get("authorization"), tool: message.params?.name, url: request.url });
    return routeFetch(request);
  };
  const call = (name: string, authorization = authorizationFor(path), activation?: { writeProducts: string[] }) =>
    handleHostedRequest(
      requestFor(path, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: {} } }),
      fetcher,
      authorization,
      undefined,
      activation,
    );
  const writeGrant = authorizationFor(path, { scopes: ["swe-interview-prep.read", "swe-interview-prep.write"] });

  const readList = await handleHostedRequest(
    requestFor(path, { jsonrpc: "2.0", id: 1, method: "tools/list" }), fetcher, authorizationFor(path),
  );
  assert.equal(readList.status, 200);
  const listedReadTools = ((await json(readList)).result as { tools: Array<{
    name: string; inputSchema: { properties: Record<string,unknown> };
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  }> }).tools;
  const practice = listedReadTools.find(({ name }) => name === "explore_practice");
  assert.ok(practice);
  assert.equal(practice.annotations?.readOnlyHint, true);
  assert.equal(practice.annotations?.destructiveHint, false);
  for (const [option, name] of Object.entries({
    status: "get_software_wars_status", leaderboard: "get_software_wars_leaderboard", scale: "browse_scale_toolkit",
  })) {
    assert.ok(practice.inputSchema.properties[option], name);
    assert.deepEqual(route.toolScopes?.[name], ["swe-interview-prep.read"]);
  }
  assert.equal(listedReadTools.some(({ name }) => name === "plan_learning"), false);
  const planTool = listedReadTools.find(({ name }) => name === "review_learning");
  assert.ok(planTool, "The existing read grant should see the native baseline assessment");
  assert.ok(planTool.inputSchema.properties.baseline);
  assert.equal(planTool.annotations?.readOnlyHint, true);
  assert.equal(planTool.annotations?.destructiveHint, false);
  assert.deepEqual(route.toolScopes?.get_initial_assessment_plan, ["swe-interview-prep.read"]);

  const plan = await call("get_initial_assessment_plan");
  assert.equal(plan.status, 200);
  const forwardedPlan = (await json(plan)).result as { structuredContent: typeof initialAssessmentFixture };
  assert.deepEqual(forwardedPlan.structuredContent, initialAssessmentFixture);
  assert.equal(seen.at(-1)?.url, "https://learn.significanthobbies.com/api/mcp");
  assert.equal(seen.at(-1)?.authorization, `Bearer ${upstreamToken(route)}`);

  for (const name of ["get_software_wars_status", "get_software_wars_leaderboard", "browse_scale_toolkit"]) {
    const response = await call(name);
    assert.equal(response.status, 200, name);
    const payload = await json(response);
    assert.equal(((payload.result as { structuredContent?: { tool?: string } }).structuredContent?.tool), name);
    assert.equal(seen.at(-1)?.url, "https://learn.significanthobbies.com/api/mcp");
    assert.equal(seen.at(-1)?.authorization, `Bearer ${upstreamToken(route)}`);
  }

  const callsBeforeUnauthorizedRead = seen.length;
  for (const name of ["get_software_wars_status", "browse_scale_toolkit", "get_initial_assessment_plan"]) {
    const unauthorizedRead = await call(name, authorizationFor(path, { scopes: [] }));
    assert.equal(unauthorizedRead.status, 403);
    assert.match(unauthorizedRead.headers.get("www-authenticate") ?? "", /swe-interview-prep\.read/u);
  }
  assert.equal(seen.length, callsBeforeUnauthorizedRead, "requests without read permission must be rejected before proxying");
  const foreignPlan = await call("get_initial_assessment_plan", authorizationFor("/anime-list/mcp"));
  assert.equal(foreignPlan.status, 401);
  assert.equal(seen.length, callsBeforeUnauthorizedRead, "The assessment must stay in the SWE audience");
  seen.length = 0;

  const read = await call("get_daily_learning_priority");
  assert.equal(read.status, 200);
  assert.deepEqual(seen.map(({ url, tool }) => [url, tool]), [
    ["https://learn.significanthobbies.com/api/mcp", "get_daily_learning_priority"],
  ]);
  assert.equal(seen[0]!.authorization, `Bearer ${upstreamToken(route)}`);

  // Before activation the write tools are neither listed nor callable, even with a write grant.
  const listed = await handleHostedRequest(
    requestFor(path, { jsonrpc: "2.0", id: 2, method: "tools/list" }), fetcher, writeGrant,
  );
  const names = ((await json(listed)).result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
  assert.equal(names.includes("review_learning"), true);
  assert.equal(names.includes("plan_learning"), false);
  const inactive = await call("create_course", writeGrant);
  assert.equal(((await json(inactive)).result as { isError: boolean }).isError, true);
  assert.equal(seen.length, 2);

  // After activation a read-only grant is refused and a write grant is forwarded.
  const activation = { writeProducts: ["swe-interview-prep"] };
  const denied = await call("create_course", authorizationFor(path), activation);
  assert.equal(denied.status, 403);
  assert.match(denied.headers.get("www-authenticate") ?? "", /swe-interview-prep\.write/u);
  const accepted = await call("create_course", writeGrant, activation);
  assert.equal(accepted.status, 200);
  assert.deepEqual(seen.at(-1)!.tool, "create_course");
});

test("Anime List proxy fixes the upstream URL and forwards the verified OAuth bearer", async () => {
  const calls: Array<{ url: string; authorization: string | null; method: string; redirect: RequestRedirect }> = [];
  const response = await handleHostedRequest(
    requestFor("/anime-list/mcp", initializeRequest(), { authorization: "Bearer oauth-chatgpt" }),
    async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      calls.push({
        url: request.url,
        authorization: request.headers.get("authorization"),
        method: request.method,
        redirect: request.redirect,
      });
      return nativeMcpResponse(request);
    },
    authorizationFor("/anime-list/mcp"),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [{
    url: "https://anime.significanthobbies.com/api/mcp",
    authorization: "Bearer animelistHeader.oauthPayload.oauthSignature",
    method: "POST",
    redirect: "manual",
  }]);
  assert.equal(JSON.stringify(await json(response)).includes("oauth-chatgpt"), false);
});

test("public Anime List exposes only catalog tools and rejects personal calls before upstream", async () => {
  const listed = await handleHostedRequest(
    requestFor("/anime-list-public/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    routeFetch,
  );
  assert.equal(listed.status, 200);
  const listedPayload = await json(listed);
  const tools = ((listedPayload.result as Record<string, unknown>).tools as Array<Record<string, unknown>>);
  assert.deepEqual(tools.map(({ name }) => name), [
    "search_titles", "get_title", "get_anime_stats",
  ]);
  assert.equal(tools.every((tool) => JSON.stringify(tool.securitySchemes) === JSON.stringify([{ type: "noauth" }])), true);

  let forwarded = false;
  const rejected = await handleHostedRequest(
    requestFor("/anime-list-public/mcp", {
      jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_watchlist", arguments: {} },
    }),
    async () => {
      forwarded = true;
      return Response.json({});
    },
  );
  assert.equal(rejected.status, 200);
  assert.equal(forwarded, false);
  assert.equal(((await json(rejected)).result as Record<string, unknown>).isError, true);

  const methodRejected = await handleHostedRequest(
    requestFor("/anime-list-public/mcp", { jsonrpc: "2.0", id: 5, method: "resources/list", params: {} }),
    async () => {
      forwarded = true;
      return Response.json({});
    },
  );
  assert.equal(methodRejected.status, 200);
  assert.equal(forwarded, false);
  assert.equal((await json(methodRejected)).error instanceof Object, true);
});

test("public Anime List fails closed if its native catalog cannot be filtered", async () => {
  const response = await handleHostedRequest(
    requestFor("/anime-list-public/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    async () => new Response("event: message\ndata: {}\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    }),
  );
  assert.equal(response.status, 502);
  assert.match(JSON.stringify(await json(response)), /cannot be safely filtered/u);
});

test("public Anime List forwards catalog calls anonymously and uses its own identity", async () => {
  const calls: Array<{ authorization: string | null; method: string | undefined }> = [];
  const initialized = await handleHostedRequest(
    requestFor("/anime-list-public/mcp", initializeRequest()),
    async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      calls.push({
        authorization: request.headers.get("authorization"),
        method: (await request.clone().json() as { method?: string }).method,
      });
      return nativeMcpResponse(request);
    },
  );
  const initializedPayload = await json(initialized);
  const serverInfo = ((initializedPayload.result as Record<string, unknown>).serverInfo as Record<string, unknown>);
  assert.equal(serverInfo.name, "anime-list-public-by-significant-hobbies");

  await handleHostedRequest(
    requestFor("/anime-list-public/mcp", {
      jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "search_anime", arguments: { pagesize: 1 } },
    }),
    async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      calls.push({
        authorization: request.headers.get("authorization"),
        method: (await request.clone().json() as { method?: string }).method,
      });
      return nativeMcpResponse(request);
    },
  );
  assert.deepEqual(calls, [
    { authorization: null, method: "initialize" },
    { authorization: null, method: "tools/call" },
  ]);
});

test("branded hosts expose only their assigned plugin routes", async () => {
  const allowed = await handleHostedRequest(
    new Request("https://mcp.highsignal.app/high-signal/mcp", {
      method: "POST",
      headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
      body: JSON.stringify(initializeRequest()),
    }),
  );
  const isolated = await handleHostedRequest(
    new Request("https://mcp.highsignal.app/starboard/mcp", {
      method: "POST",
      headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
      body: JSON.stringify(initializeRequest()),
    }),
  );
  assert.equal(allowed.status, 200);
  assert.equal(isolated.status, 404);
});

test("canonical Anchor hostname exposes only the Anchor route", async () => {
  let calls = 0;
  for (const path of Object.keys(HOSTED_ROUTES)) {
    const response = await handleProductionRequest(
      new Request(`https://mcp.significanthobbies.com${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(initializeRequest()),
      }),
      async () => { calls += 1; return Response.json({}); },
    );
    assert.equal(response.status, path === "/anchor/mcp" ? 401 : 404, path);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.equal(calls, 0);
});

test("Studio landing preserves endpoint cards and adds bundled footer navigation", async () => {
  const response = await handleHostedRequest(new Request("https://calorie-mcp.significanthobbies.com/"));
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<studio-footer data-mode="dark">/u);
  assert.match(html, /<footer data-fleet-footer="studio" data-catalog-id="chatgpt-connections"/u);
  assert.match(html, /src="https:\/\/calorie-mcp\.significanthobbies\.com\/footer-art\/chatgpt-connections\.webp"/u);
  assert.match(html, /<link rel="stylesheet" href="\/footer.css">/u);
  assert.match(html, /<script type="module" src="\/footer.js"><\/script>/u);
  assert.doesNotMatch(html, /fleet-footer-extension|sassmaker\.com\/project-strip\.js|ai-chat-footer\.js|data-subscribe/u);
  const navigation = html.match(/<nav aria-label="Footer"[\s\S]*?<\/nav>/u)?.[0] ?? "";
  assert.match(navigation, /browse connections/u);
  assert.equal((navigation.match(/href="#connection-/gu) ?? []).length, Object.keys(HOSTED_ROUTES).length);
  assert.equal((html.match(/<li class="card" id="connection-/gu) ?? []).length, Object.keys(HOSTED_ROUTES).length);
  assert.equal(
    response.headers.get("Content-Security-Policy"),
    "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; " +
      "script-src 'self'; connect-src https://sassmaker.com https://api.sassmaker.com; " +
      "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
});

for (const [name, contentType] of [
  ["footer.css", "text/css; charset=utf-8"],
  ["footer.js", "text/javascript; charset=utf-8"],
]) {
  test(`${name} serves installed library bytes with safe GET/HEAD semantics`, async () => {
    const url = `https://mcp.example/${name}`;
    const response = await handleHostedRequest(new Request(url));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), contentType);
    assert.equal(response.headers.get("Cache-Control"), "public, max-age=300");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(response.headers.get("Cross-Origin-Resource-Policy"), "same-origin");
    const expected = await readFile(new URL(`../../node_modules/@saas-maker/ui/${name}`, import.meta.url));
    const actual = Buffer.from(await response.arrayBuffer());
    assert.equal(createHash("sha256").update(actual).digest("hex"), createHash("sha256").update(expected).digest("hex"));
    const head = await handleHostedRequest(new Request(url, { method: "HEAD" }));
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("Content-Type"), contentType);
    assert.equal(head.headers.get("Content-Length"), String(expected.length));
    assert.equal(await head.text(), "");
    const post = await handleHostedRequest(new Request(url, { method: "POST" }));
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("Allow"), "GET, HEAD");
  });
}

test("Connections original art route serves the approved WebP bytes with safe headers", async () => {
  const response = await handleHostedRequest(
    new Request("https://calorie-mcp.significanthobbies.com/footer-art/chatgpt-connections.webp"),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/webp");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(response.headers.get("content-length"), "176184");
  assert.equal(
    createHash("sha256").update(new Uint8Array(await response.arrayBuffer())).digest("hex"),
    "e50bddb84c098f150d62656e06f38319b9436cdbb2541bfa77efa066f69d311e",
  );

  const head = await handleHostedRequest(
    new Request("https://calorie-mcp.significanthobbies.com/footer-art/chatgpt-connections.webp", { method: "HEAD" }),
  );
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "176184");
  assert.equal(await head.text(), "");
});

test("Precise local font assets include exact source bytes, licenses, and provenance", async () => {
  const expected = [
    ["geist.woff2", "font/woff2", "19f9c92546aa300c312235e3125af1b81394d8db9a4bc4a425cd5b641d2d54e1"],
    ["geistmono.woff2", "font/woff2", "3f98383b122fe015a48536cd4a1cda855a201718923ffe74931a01597107b9b5"],
    ["newsreader.woff2", "font/woff2", "6e4f2958c3a7c4a80acde4e5a679abe7e01bc1e30b92be3c7a8b696ef401d101"],
    ["geist-OFL.txt", "text/plain", "1781d2806a07d91c4edf4740b88449fab7d0eadad53f7c351b94cd4d4eb8c00f"],
    ["geistmono-OFL.txt", "text/plain", "1781d2806a07d91c4edf4740b88449fab7d0eadad53f7c351b94cd4d4eb8c00f"],
    ["newsreader-OFL.txt", "text/plain", "fdfad38143ec470553cae82a1e45320bdd1b9ec70415d37bd0171051d8a4ded8"],
    ["provenance.json", "application/json", "c97362ecb4865f119caa9725ac0fa777d57d43f87898777b4fbd844247a96ccb"],
    ["README.md", "text/markdown", "ffeed133d48f9e85a619f2d973c9b0e6071b0a77e1779e7db6038a5c31dfc46c"],
  ] as const;
  for (const [name, contentType, sha256] of expected) {
    const path = `/fonts/fleet-footer-precise-v1/${name}`;
    const response = await handleHostedRequest(
      new Request(`https://calorie-mcp.significanthobbies.com${path}`),
    );
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("content-type")?.split(";", 1)[0], contentType, path);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", path);
    assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin", path);
    assert.equal(
      createHash("sha256").update(new Uint8Array(await response.arrayBuffer())).digest("hex"),
      sha256,
      path,
    );
  }

  const head = await handleHostedRequest(
    new Request("https://calorie-mcp.significanthobbies.com/fonts/fleet-footer-precise-v1/geist.woff2", { method: "HEAD" }),
  );
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "29400");
  assert.equal(await head.text(), "");

  const unknown = await handleHostedRequest(
    new Request("https://calorie-mcp.significanthobbies.com/fonts/fleet-footer-precise-v1/other.woff2"),
  );
  assert.equal(unknown.status, 404);
  const post = await handleHostedRequest(
    new Request("https://calorie-mcp.significanthobbies.com/fonts/fleet-footer-precise-v1/geist.woff2", { method: "POST" }),
  );
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");
});

test("Anime List proxy rejects upstream redirects without forwarding them", async () => {
  const response = await handleHostedRequest(
    requestFor("/anime-list/mcp", initializeRequest()),
    async () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/" } }),
    authorizationFor("/anime-list/mcp"),
  );

  assert.equal(response.status, 502);
  assert.equal(response.headers.has("location"), false);
  assert.match(JSON.stringify(await json(response)), /redirects are not allowed/u);
});

test("public routes reject credentials and use anonymous upstream reads", async () => {
  const rejected = await handleHostedRequest(
    requestFor("/starboard/mcp", initializeRequest(), { authorization: "Bearer accidental" }),
  );
  assert.equal(rejected.status, 401);

  const calls: Array<{ url: string; authorization: string | null }> = [];
  const response = await handleHostedRequest(
    requestFor("/research-papers/mcp", {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "list_hot_papers", arguments: { limit: 1, offset: 0 } },
    }),
    async (input, init) => {
      calls.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
      return Response.json([{ paper_id: "arxiv:one", source: "arxiv" }], {
        headers: { "Last-Modified": "Tue, 11 Aug 2026 00:00:00 GMT" },
      });
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [{
    url: "https://papers.highsignal.app/data/hot.json",
    authorization: null,
  }]);
  const body = JSON.stringify(await json(response));
  assert.equal(body.includes("public-static"), true);
  assert.equal(body.includes("Tue, 11 Aug 2026 00:00:00 GMT"), true);
});

test("protocol boundary rejects unsupported routes, origins, methods, and oversized bodies", async () => {
  const unknown = await handleHostedRequest(requestFor("/unknown/mcp", initializeRequest()));
  assert.equal(unknown.status, 404);

  const badOrigin = await handleHostedRequest(
    requestFor("/starboard/mcp", initializeRequest(), { origin: "https://evil.example" }),
  );
  assert.equal(badOrigin.status, 403);

  const get = await handleHostedRequest(new Request("https://mcp.example/starboard/mcp"));
  assert.equal(get.status, 405);

  const oversized = await handleHostedRequest(
    new Request("https://mcp.example/starboard/mcp", {
      method: "POST",
      headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
      body: JSON.stringify({ value: "x".repeat(256_001) }),
    }),
  );
  assert.equal(oversized.status, 413);
});

test("native proxy rejects an oversized streamed upstream response", async () => {
  const chunk = new Uint8Array(600_000);
  const response = await handleHostedRequest(
    requestFor("/anime-list/mcp", initializeRequest()),
    async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    }), {
      headers: { "Content-Type": "application/json" },
    }),
    authorizationFor("/anime-list/mcp"),
  );
  assert.equal(response.status, 502);
  assert.match(JSON.stringify(await json(response)), /exceeded the size limit/u);
});

test("invalid JSON-RPC remains a bounded protocol error", async () => {
  const response = await handleHostedRequest(
    requestFor("/starboard/mcp", { jsonrpc: "2.0", id: 6, method: "unknown", params: {} }),
  );
  assert.equal(response.status, 200);
  const text = JSON.stringify(await json(response));
  assert.equal(text.includes("Method not found"), true);
  assert.equal(text.length < 10_000, true);
});


test("Anchor completes discovery after an empty initialized acknowledgement", async () => {
  const authorization = authorizationFor("/anchor/mcp");
  const initialized = await handleHostedRequest(requestFor("/anchor/mcp", initializeRequest()), routeFetch, authorization);
  assert.equal(initialized.status, 200);
  const acknowledged = await handleHostedRequest(requestFor("/anchor/mcp", {
    jsonrpc: "2.0", method: "notifications/initialized",
  }), routeFetch, authorization);
  assert.equal(acknowledged.status, 202);
  assert.equal(await acknowledged.text(), "");
  assert.equal(acknowledged.headers.get("cache-control"), "no-store");
  const listed = await handleHostedRequest(requestFor("/anchor/mcp", {
    jsonrpc: "2.0", id: 2, method: "tools/list",
  }), routeFetch, authorization);
  assert.equal(listed.status, 200);
  const result = (await json(listed)).result as { tools: { name: string; description: string }[] };
  assert.deepEqual(result.tools.map((tool) => tool.name), ["anchor_status", "connect_icloud", "request_icloud_disconnect", "anchor_get_capabilities", "anchor_list_records", "anchor_get_record"]);
  for (const name of ["anchor_list_records", "anchor_get_record"]) {
    const description = result.tools.find((tool) => tool.name === name)!.description;
    assert.equal(description,`Native description for ${name}.`);
  }
  assert.equal(result.tools.find((tool) => tool.name === "anchor_get_capabilities")!.description, "Native description for anchor_get_capabilities.");
});

test("Anchor rejects invalid notification acknowledgements and empty tool responses", async () => {
  const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
  for (const { message, status, body, contentType } of [
    { message: { ...notification, id: 0 }, status: 202, body: null },
    { message: { ...notification, id: null }, status: 202, body: null },
    { message: notification, status: 202, body: "unexpected content" },
    { message: notification, status: 202, body: JSON.stringify({ result: {} }), contentType: "application/json" },
    { message: { jsonrpc: "2.0", id: 1, method: "tools/list" }, status: 202, body: null },
  ]) {
    const response = await handleHostedRequest(
      requestFor("/anchor/mcp", message),
      async () => new Response(body, { status, headers: contentType ? { "Content-Type": contentType } : {} }),
      authorizationFor("/anchor/mcp"),
    );
    assert.equal(response.status, 502, JSON.stringify({ message, status, contentType }));
  }
});

test("Anchor rejects unqualified writes and old legacy tools before forwarding", async () => {
  let calls=0;
  const fetchImpl:typeof fetch=async(input,init)=>{
    calls++;
    const request=input instanceof Request?input:new Request(input,init);
    assert.equal(request.url,"https://anchor-icloud-mcp.sarthakagrawal927.workers.dev/mcp");
    assert.equal(request.headers.get("authorization"),`Bearer ${upstreamToken(HOSTED_ROUTES["/anchor/mcp"]!)}`);
    const message=await request.json() as {params:{arguments:{requestId:string}}};
    assert.equal(message.params.arguments.requestId,"stable-request");
    return Response.json({jsonrpc:"2.0",id:5,result:{structuredContent:{status:"pending"}}});
  };
  const body={jsonrpc:"2.0",id:5,method:"tools/call",params:{name:"anchor_create_tag",arguments:{requestId:"stable-request"}}};
  const active={writeProducts:["anchor","anchor-icloud-read","anchor-icloud"]};
  const denied=await handleHostedRequest(requestFor("/anchor/mcp",body),fetchImpl,authorizationFor("/anchor/mcp"),undefined,active);
  assert.equal(denied.status,403);
  assert.match(denied.headers.get("www-authenticate")??"",/insufficient_scope/u);
  assert.equal(calls,0);
  const legacy=await handleHostedRequest(requestFor("/anchor/mcp",{...body,params:{...body.params,name:"anchor_queue_focus_command"}}),
    fetchImpl,authorizationFor("/anchor/mcp",{scopes:["anchor.read","anchor.write","anchor.icloud.write"]}),undefined,active);
  assert.equal(((await json(legacy)).result as {isError:boolean}).isError,true);
  const dormant=await handleProductionRequest(requestFor("/anchor/mcp",body),fetchImpl,
    authorizationFor("/anchor/mcp",{scopes:["anchor.read","anchor.icloud.write"]}),undefined,{writeProducts:[]});
  assert.equal(((await json(dormant)).result as {isError:boolean}).isError,true);
  assert.equal(calls,0);
  const accepted=await handleHostedRequest(requestFor("/anchor/mcp",body),fetchImpl,
    authorizationFor("/anchor/mcp",{scopes:["anchor.read","anchor.icloud.write"]}),undefined,active);
  assert.equal(accepted.status,200);
  assert.equal(calls,1);
});

test("Anchor filters undisclosed tools and blocks alternate protocol methods", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [
      { name: "anchor_get_capabilities", annotations: { readOnlyHint: true } },
      { name: "hidden_admin_tool" },
    ] } });
  };
  const response = await handleHostedRequest(requestFor("/anchor/mcp", {
    jsonrpc: "2.0", id: 1, method: "tools/list",
  }), fetchImpl, authorizationFor("/anchor/mcp"));
  const tools = ((await json(response)).result as { tools: { name: string }[] }).tools;
  assert.deepEqual(tools.map((tool) => tool.name), ["anchor_get_capabilities"]);
  const blocked = await handleHostedRequest(requestFor("/anchor/mcp", {
    jsonrpc: "2.0", id: 2, method: "resources/read",
  }), fetchImpl, authorizationFor("/anchor/mcp"));
  assert.equal(((await json(blocked)).error as { code: number }).code, -32601);
  assert.equal(calls, 1);
});


test("Anchor's dormant route uses private iCloud reads without legacy writes", async () => {
  const endpoint="https://anchor-icloud-mcp.sarthakagrawal927.workers.dev/mcp";
  let calls=0;
  const fetchImpl:typeof fetch=async(input,init)=>{
    const request=input instanceof Request?input:new Request(input,init);
    assert.equal(request.url,endpoint);calls++;
    return nativeMcpResponse(request,"anchor-by-significant-hobbies");
  };
  const read=authorizationFor("/anchor/mcp",{scopes:["anchor.read","anchor.write"]});
  const init=await handleProductionRequest(requestFor("/anchor/mcp",initializeRequest()),fetchImpl,read);
  assert.equal(init.status,200);
  const denied=await handleProductionRequest(requestFor("/anchor/mcp",{jsonrpc:"2.0",id:3,method:"tools/call",params:{name:"anchor_create_record",arguments:{}}}),fetchImpl,read);
  assert.equal(((await json(denied)).result as {isError:boolean}).isError,true);
  assert.equal(calls,1);
});

test("Anchor initial authorization requests delegated read permission", async () => {
  const response=await handleHostedRequest(requestFor("/anchor/mcp",initializeRequest()),routeFetch);
  assert.equal(response.status,401);
  assert.match(response.headers.get("www-authenticate")??"",/scope="anchor.read"/u);
});

test("Anime List uses the exact delegated permissions for reads and mutations", async () => {
  const path = "/anime-list/mcp";
  const tools = HOSTED_ROUTES[path]!.toolScopes!;
  const writes = Object.keys(tools).filter((name) => tools[name]!.includes("anime-list.write"));
  assert.deepEqual(writes.sort(), [
    "manage_watchlist_tags", "record_recommendation_feedback", "remove_watchlist_entries",
    "set_franchise_monitor", "update_user_preferences", "upsert_watchlist_entries",
  ]);
  let calls = 0;
  const upstream: typeof fetch = async () => {
    calls++;
    return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
  };
  const read = authorizationFor(path);
  const write = authorizationFor(path, { scopes: ["anime-list.read", "anime-list.write"] });
  function call(name: string) {
    return requestFor(path, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } });
  }
  const initial = await handleHostedRequest(requestFor(path, initializeRequest()), upstream);
  assert.match(initial.headers.get("www-authenticate") ?? "", /scope="anime-list.read"/u);
  for (const name of writes) {
    const denied = await handleHostedRequest(call(name), upstream, read);
    assert.equal(denied.status, 403, name);
    assert.match(denied.headers.get("www-authenticate") ?? "", /scope="anime-list.read anime-list.write"/u);
    assert.equal(((await json(denied)).error as {code:number}).code, -32000);
  }
  assert.equal(calls, 0);
  assert.equal((await handleHostedRequest(call("get_streaming_links"), upstream, read)).status, 200);
  for (const name of writes) {
    assert.equal((await handleHostedRequest(call(name), upstream, write)).status, 200, name);
  }
  assert.equal(calls, writes.length + 1);
});

test("Anime List proxies catalog and private viewing plan reads under the existing read grant", async () => {
  const path = "/anime-list/mcp";
  const route = HOSTED_ROUTES[path]!;
  const viewingPlan = ["get_schedule_items", "get_schedule_timeline"];
  const readNames = ["get_manga_stats", "get_catalog_updates", ...viewingPlan];
  const publicRoute = HOSTED_ROUTES["/anime-list-public/mcp"]!;
  assert.ok(publicRoute.kind === "native");
  for (const name of viewingPlan) assert.equal(publicRoute.allowedTools?.includes(name), false);
  const seen: Array<{ authorization: string | null; tool: string | undefined; url: string }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const message = await request.clone().json() as { params?: { name?: string } };
    seen.push({ authorization: request.headers.get("authorization"), tool: message.params?.name, url: request.url });
    return routeFetch(request);
  };
  const readGrant = authorizationFor(path);
  const list = await handleHostedRequest(
    requestFor(path, { jsonrpc: "2.0", id: 1, method: "tools/list" }), fetcher, readGrant,
  );
  assert.equal(list.status, 200);
  const tools = ((await json(list)).result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }> }).tools;
  for (const name of readNames) {
    const tool = tools.find((candidate) => candidate.name === visibleCall(hostedViews(route.id)!, name, {}).name);
    assert.ok(tool, `${name} should be listed under the read grant`);
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.equal(tool.annotations?.destructiveHint, false);
    assert.deepEqual(route.toolScopes?.[name], ["anime-list.read"]);
  }

  for (const name of readNames) {
    const response = await handleHostedRequest(
      requestFor(path, { jsonrpc: "2.0", id: 2, method: "tools/call", params: visibleCall(hostedViews(route.id)!, name, {}) }),
      fetcher,
      readGrant,
    );
    assert.equal(response.status, 200, name);
    const payload = await json(response);
    assert.equal(((payload.result as { structuredContent?: { tool?: string } }).structuredContent?.tool), name);
    assert.equal(seen.at(-1)?.url, "https://anime.significanthobbies.com/api/mcp");
    assert.equal(seen.at(-1)?.authorization, `Bearer ${upstreamToken(route)}`);
  }

  const callsBeforeUnauthorizedRead = seen.length;
  for (const name of readNames) {
    const call = { jsonrpc: "2.0", id: 3, method: "tools/call", params: visibleCall(hostedViews(route.id)!, name, {}) };
    const missingScope = await handleHostedRequest(
      requestFor(path, call),
      fetcher,
      authorizationFor(path, { scopes: [] }),
    );
    assert.equal(missingScope.status, 403, name);
    assert.match(missingScope.headers.get("www-authenticate") ?? "", /anime-list\.read/u);
    const anonymous = await handleHostedRequest(requestFor(path, call), fetcher);
    assert.equal(anonymous.status, 401, name);
  }
  assert.equal(seen.length, callsBeforeUnauthorizedRead, "unauthorized reads must be rejected before proxying");
});

test("disabling Anime List writes keeps signed-in reads, filters listings and rejects calls before forwarding", async () => {
  const path = "/anime-list/mcp";
  const read = authorizationFor(path);
  const off = { writeProducts: ["anchor"] };
  const legacy = ["list_watchlist", "list_manga_watchlist", "get_watchlist_enriched", "get_manga_watchlist_enriched"];
  const reads = ["get_watchlist", "get_watchlist_entry", "get_watchlist_stats"];
  const listed = [...legacy.map(name => ({name, inputSchema: {type:"object"}})), ...reads.map(name => ({name, inputSchema: {type:"object"}})), { name: "remove_watchlist_entries" }, { name: "unknown" }];
  let calls = 0;
  const upstream: typeof fetch = async () => { calls++; return Response.json({ jsonrpc: "2.0", id: 41, result: { tools: listed } }); };
  const send = (method: string, params: object) => handleProductionRequest(requestFor(path, { jsonrpc: "2.0", id: 41, method, params }), upstream, read, undefined, off);
  assert.equal((await send("tools/call", { name: "get_watchlist", arguments: {} })).status, 200);
  const manifest = (await json(await send("tools/list", {}))).result as { tools: { name: string; securitySchemes: unknown }[] };
  assert.deepEqual(manifest.tools.map(t=>[t.name,t.securitySchemes]), [["get_library",[{type:"oauth2",scopes:["anime-list.read"]}]]]);
  for (const name of legacy) {
    assert.equal((await send("tools/call", { name, arguments: {} })).status, 200);
  }
  const absent = await json(await send("tools/call", { name: "remove_watchlist_entries", arguments: {} }));
  assert.equal((absent.result as {isError:boolean}).isError, true);
  const alternate = await json(await send("resources/read", {}));
  assert.equal(alternate.id, 41);
  const disabled = await json(await send("tools/call", { name: "update_taste_profile", arguments: { reaction: {} } }));
  assert.equal((disabled.result as {isError:boolean}).isError, true);
  assert.equal(calls, 2 + legacy.length);
});

test("both Anime List grants discover write tools and ChatGPT receives the tool-level reauthorization signal", async () => {
  const path = "/anime-list/mcp";
  const scopes = ["anime-list.read","anime-list.write"];
  const read = authorizationFor(path);
  const write = authorizationFor(path,{scopes});
  let calls = 0;
  const upstream: typeof fetch = async () => {
    calls++;
    return Response.json({jsonrpc:"2.0",id:3,result:{tools:[
      {name:"get_watchlist",inputSchema:{type:"object"},annotations:{readOnlyHint:true,destructiveHint:false}},
      {name:"remove_watchlist_entries",annotations:{readOnlyHint:false,destructiveHint:true}},
      {name:"not_authorized"},
    ]}});
  };
  for (const grant of [read,write]) {
    const listed = await handleHostedRequest(requestFor(path,{jsonrpc:"2.0",id:3,method:"tools/list",params:{}}),upstream,grant);
    const result = (await json(listed)).result as {tools: {name:string;annotations:unknown;securitySchemes:unknown;_meta:{securitySchemes:unknown}}[]};
    assert.deepEqual(result.tools.map(t=>t.name),["get_library","remove_watchlist_entries"]);
    assert.deepEqual(result.tools[1]!.securitySchemes,[{type:"oauth2",scopes}]);
    assert.deepEqual(result.tools[1]!._meta.securitySchemes,result.tools[1]!.securitySchemes);
    assert.deepEqual(result.tools[1]!.annotations,{readOnlyHint:false,destructiveHint:true});
  }
  const denied=await handleHostedRequest(requestFor(path,{jsonrpc:"2.0",id:4,method:"tools/call",params:{
    name:"remove_watchlist_entries",arguments:{},_meta:{"openai/locale":"en-US"},
  }}),upstream,read);
  assert.equal(denied.status,200);
  const result=(await json(denied)).result as {isError:boolean;_meta:Record<string,string[]>};
  assert.equal(result.isError,true);
  assert.deepEqual(result._meta["mcp/www_authenticate"],[denied.headers.get("www-authenticate")]);
  assert.match(denied.headers.get("www-authenticate") ?? "",/error_description="/);
  assert.equal(calls,2);
});

test("the explicit write setup URL requests both delegated scopes only when activation is enabled", async () => {
  const path = "/anime-list/mcp?access=write";
  const on = await handleHostedRequest(requestFor(path,initializeRequest()));
  assert.equal(on.status,401);
  assert.match(on.headers.get("www-authenticate") ?? "",/scope="anime-list.read anime-list.write"/u);
  const off = await handleProductionRequest(requestFor(path,initializeRequest()),routeFetch,undefined,undefined,{writeProducts:[]});
  assert.equal(off.status,401);
  assert.match(off.headers.get("www-authenticate") ?? "",/scope="anime-list.read"/u);
});

test("the hosted Food source changes only with the explicit TechData setting", async (t) => {
  const baseEnv = {} as HostedWorkerEnv;
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    paths.push(url.origin + url.pathname);
    const data = { products: [{ name: "Food product" }], pagination: { total: 1, pages: 1, page: 1, pageSize: 10 } };
    return Response.json(url.origin === "https://data.highsignal.app" ? {
      data, provenance: { source: "Food", sourceUrl: "https://food.significanthobbies.com" },
    } : data);
  });
  for (const flag of [undefined, "false", "techdata"]) {
    const response = await worker.fetch(new Request("https://mcp.highsignal.app/techdata/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "X-Fleet-QA": "1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: flag === "false" ? { name: "search_food_products", arguments: {} } : { name: "explore_food", arguments: {products:{}} } }),
    }), { ...baseEnv, ...(flag === undefined ? {} : { TECHDATA_FOOD_SOURCE: flag }) });
    assert.equal(response.status, 200);
    const result = await response.json() as { result: { structuredContent: { items?: unknown[] } } };
    assert.deepEqual(result.result.structuredContent.items, [{ name: "Food product" }]);
  }
  assert.deepEqual(paths, ["https://food.significanthobbies.com/api/products", "https://food.significanthobbies.com/api/products", "https://data.highsignal.app/api/food/products"]);
});


test("Calorie iCloud writes are gated and independently scoped", async () => {
  const path = "/calorie/mcp";
  const writes = ["disconnect_icloud", "create_journal_record", "update_journal_record", "delete_journal_record", "log_saved_food"];
  const active = { writeProducts: ["calorie"] };
  const route = HOSTED_ROUTES[path]!;
  assert.equal(route.kind, "native");
  assert.deepEqual(Object.entries(route.toolScopes!).filter(([, scopes]) => scopes.includes("calorie.write")).map(([name]) => name).sort(), writes.sort());
  const read = authorizationFor(path);
  const write = authorizationFor(path, { scopes: ["calorie.read", "calorie.write"] });
  let calls = 0;
  const upstream: typeof fetch = async (input, init) => {
    calls++;
    const request = input instanceof Request ? input : new Request(input, init);
    assert.equal(request.url, "https://calorie-icloud-mcp.sarthakagrawal927.workers.dev/mcp");
    assert.equal(request.headers.get("Authorization"), "Bearer calorieHeader.oauthPayload.oauthSignature");
    return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
  };
  const call = (name: string) => requestFor(path, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } });
  for (const name of writes) {
    const denied = await handleProductionRequest(call(name), upstream, read, undefined, active);
    assert.equal(denied.status, 403);
    assert.match(denied.headers.get("www-authenticate") ?? "", /calorie\.read calorie\.write/u);
  }
  assert.equal(calls, 0);
  for (const name of writes) assert.equal((await handleProductionRequest(call(name), upstream, write, undefined, active)).status, 200);
  assert.equal(calls, writes.length);
  const unknown = await handleProductionRequest(call("admin_reset"), upstream, write, undefined, active);
  assert.equal(((await json(unknown)).result as { isError: boolean }).isError, true);
  const disabled = await handleProductionRequest(call("create_journal_record"), upstream, write, undefined, { writeProducts: [] });
  assert.equal(calls, writes.length);
  const disabledResult = await json(disabled);
  assert.ok(disabledResult.error || (disabledResult.result as { isError?: boolean } | undefined)?.isError);
  assert.equal((await handleProductionRequest(call("get_icloud_connection"), upstream, read, undefined, { writeProducts: [] })).status, 200);
  assert.equal(calls, writes.length + 1);
});


test("Calorie shared private iCloud retains read access when journal writes are disabled", () => {
  const route = HOSTED_ROUTES["/calorie/mcp"]!;
  const staged = routeForActivation(route, []);
  assert.equal(staged.kind, "native");
  assert.equal(staged.writeScope, undefined);
  assert.deepEqual(staged.toolScopes?.connect_icloud, ["calorie.read"]);
  assert.deepEqual(staged.toolScopes?.request_icloud_disconnect, ["calorie.read"]);
  assert.equal(staged.toolScopes?.create_journal_record, undefined);
  assert.equal(staged.toolScopes?.disconnect_icloud, undefined);
});

test("Calorie hosted access always uses the qualified shared companion with unchanged delegated consent", () => {
  const route = HOSTED_ROUTES["/calorie/mcp"]!;
  for (const flags of [[], ["calorie"], ["calorie-icloud-read"], ["calorie-icloud-shared"],
    ["calorie-icloud-shared", "calorie-icloud-read", "calorie"]]) {
    const active = routeForActivation(route, flags);
    assert.equal(active.kind, "native");
    assert.equal(active.kind === "native" && active.upstreamUrl, "https://calorie-icloud-mcp.sarthakagrawal927.workers.dev/mcp");
    assert.equal(active.kind === "native" && active.upstreamTimeoutMs, 45_000);
    assert.equal(active.oauthAudience, route.oauthAudience);
    assert.equal(active.scope, "calorie.read");
    assert.deepEqual(active.toolScopes?.request_icloud_disconnect, ["calorie.read"]);
    assert.equal(active.writeScope, flags.includes("calorie") ? "calorie.write" : undefined);
    assert.deepEqual(active.toolScopes?.create_journal_record, flags.includes("calorie") ? ["calorie.read", "calorie.write"] : undefined);
  }
});

// The hosted journal servers publish a subset of the gateway's rollout
// allowlists. Exercise those manifests separately from older device modes.
const journalNames = {
  anchor: [
    "anchor_hosted_execute",
    "anchor_hosted_get_analytics",
    "anchor_hosted_get_category_drift",
    "anchor_hosted_get_planner_day",
    "anchor_hosted_get_quarter_goal_review",
    "anchor_hosted_get_record",
    "anchor_hosted_list_quarter_review_items",
    "anchor_hosted_list_records",
    "anchor_hosted_timer_command",
    "anchor_hosted_timer_status",
    "begin_hosted_device_enrollment",
    "get_device_execution_status",
    "get_hosted_journal_status",
    "get_icloud_connection",
    "list_hosted_devices",
    "revoke_hosted_device_access",
    "revoke_hosted_journal_access"
  ],
  calorie: [
    "begin_hosted_device_recovery",
    "compare_reports",
    "confirm_report_import",
    "create_journal_record",
    "delete_journal_record",
    "delete_report",
    "delete_workout",
    "get_daily_metrics",
    "get_daily_nutrition",
    "get_device_execution_status",
    "get_history",
    "get_hosted_journal_status",
    "get_icloud_connection",
    "get_journal_record",
    "get_journal_record_schema",
    "get_nutrition_history",
    "get_report",
    "get_workout",
    "list_events",
    "list_goal_cycles",
    "list_journal_records",
    "list_markers",
    "list_reports",
    "list_workouts",
    "log_saved_food",
    "request_app_screenshot",
    "revoke_hosted_journal_access",
    "save_workout",
    "search_saved_foods",
    "set_daily_context",
    "set_routine_check_in",
    "stage_report_import",
    "update_journal_record"
  ],
};
const writeProducts = ["anchor", "anchor-icloud-read", "anchor-icloud", "anchor-icloud-execution",
  "anchor-hosted-journal", "calorie", "calorie-icloud-execution", "calorie-hosted-journal", "anime-list", "swe-interview-prep"];

for (const [id, before, after] of [
  ["anime-list", 38, 11], ["calorie", 33, 9], ["anchor", 17, 5],
  ["high-signal", 16, 4], ["techdata", 43, 9],
  ["swe-interview-prep", 36, 8], ["starboard", 8, 3], ["significant-hobbies", 8, 3],
  ["saas-maker", 8, 3], ["paths", 5, 2], ["research-papers", 3, 2], ["setline", 5, 2],
] as const) {
  test(id + " advertises each operation once and retains its exact authority", async () => {
    const path = "/" + id + "/mcp";
    const route = routeForActivation(HOSTED_ROUTES[path]!, writeProducts);
    const views = hostedViews(id)!;
    const operations = route.kind === "adapter" ? Object.keys(route.app.tools)
      : id === "anchor" || id === "calorie" ? journalNames[id] : Object.keys(route.toolScopes!);
    assert.equal(operations.length, before);
    const scopes = [route.scope!, route.writeScope!];
    const auth = route.audience === "personal" ? authorizationFor(path, { scopes: scopes.filter(Boolean) }) : undefined;
    const calls: unknown[] = [];
    const upstream: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (route.kind === "adapter") {
        calls.push([req.method, req.url]);
        return Response.json({error:"fixture"}, {status:404});
      }
      const {method, params} = await req.json() as {method:string; params:unknown};
      if (method === "tools/list") return Response.json({jsonrpc:"2.0",id:7,result:{tools:operations.map(name => {
        const required = route.toolScopes?.[name];
        assert.ok(required, name);
        return { name, inputSchema:{type:"object",properties:{value:{type:"integer"}}},
          annotations:{readOnlyHint:required.length === 1, destructiveHint:required.length > 1} };
      })}});
      calls.push(params);
      return Response.json({jsonrpc:"2.0",id:7,result:{content:[{type:"text",text:"ok"}]}});
    };
    const send = (method:string, params:unknown, grant = auth) => handleProductionRequest(
      requestFor(path, {jsonrpc:"2.0", id:7, method, params}), upstream, grant, undefined, {writeProducts});
    if (id === "high-signal") {
      const initialized = await json(await send("initialize", initializeRequest().params));
      assert.match((initialized.result as {instructions:string}).instructions, /read_brief\.edition/);
    }
    const list = await send("tools/list", {});
    assert.equal(list.status, 200);
    const {tools} = (await json(list)).result as {tools:Array<{name:string;securitySchemes:unknown;
      inputSchema:{properties:Record<string,unknown>};annotations:{readOnlyHint:boolean}}>};
    assert.equal(tools.length, after);
    const advertised = tools.flatMap(tool => views[tool.name]
      ? Object.keys(tool.inputSchema.properties).map(key => views[tool.name]!.choices[key]!)
      : [tool.name]);
    assert.deepEqual(advertised.sort(), [...operations].sort());
    for (const name of operations) {
      const args = {value: 12};
      const params = visibleCall(views, name, args);
      const tool = tools.find(t => t.name === params.name)!;
      if (route.kind === "adapter") {
        const msg = {method:"tools/call",params};
        assert.deepEqual((resolveMessage(views, msg) ?? msg).params,{name,arguments:args});
        // Compare SDK validation, dispatched requests and errors for every
        // operation with a synthetic missing upstream record.
        const probe = async (call: unknown) => {
          const response = await send("tools/call", call);
          const payload = await json(response);
          const result = payload.result as {structuredContent?: Record<string,unknown>};
          if (result?.structuredContent) delete result.structuredContent.generatedAt;
          return {status:response.status, payload, requests:calls.splice(0)};
        };
        const cached = await probe({name,arguments:{}});
        assert.deepEqual(await probe(visibleCall(views,name,{})), cached, name);
        if (name === "get_daily_brief") assert.equal(cached.requests.length,1);
        assert.equal(tool.annotations.readOnlyHint,true);
        assert.deepEqual(tool.securitySchemes,route.audience === "personal" ? [{type:"oauth2",scopes:[route.scope]}] : [{type:"noauth"}]);
        continue;
      }
      const required = route.toolScopes![name]!;
      assert.deepEqual(tool.securitySchemes,[{type:"oauth2",scopes:required}]);
      assert.equal(tool.annotations.readOnlyHint,required.length === 1);
      if (required.length > 1) {
        assert.equal((await send("tools/call", params, authorizationFor(path))).status,403,name);
        assert.equal(calls.length,0);
      }
      for (const call of [params, {name,arguments:args}]) {
        const result = await send("tools/call", call);
        assert.equal(result.status,200,name);
        assert.deepEqual(calls.splice(0),[{name,arguments:args}]);
      }
    }
    const group = Object.keys(views)[0]!;
    const [a,b] = Object.keys(views[group]!.choices);
    for (const args of [null,{},[],{constructor:{}},{[a!]:{},[b!]:{}},{[a!]:1}]) {
      const rejected = await json(await send("tools/call",{name:group,arguments:args}));
      assert.equal((rejected.error as {code:number}).code,-32602);
      assert.equal(calls.length,0);
    }
  });
}

test("nested schemas retain references and cannot combine different grants", () => {
  const views = hostedViews("anime-list")!;
  const schema = {type:"object", $defs:{id:{type:"integer"}},properties:{id:{$ref:"#/$defs/id"}}};
  const source = {name:"search_anime",inputSchema:schema,securitySchemes:[{type:"noauth"}]};
  const [tool, standalone] = presentTools(views, [source,
    {name:"set_franchise_monitor",description:"First use search_anime."}]);
  assert.equal(standalone?.description, "First use search_titles.anime.");
  assert.deepEqual(presentTools(views, [{name:"search_anime"}]), []);
  assert.match(JSON.stringify(tool), /#\/properties\/anime\/\$defs\/id/);
  assert.equal(schema.properties.id.$ref, "#/$defs/id");
  assert.throws(() => presentTools(views,[source,{...source,name:"search_manga",securitySchemes:[{type:"oauth2"}]}]),
    /permission requirements/);
});
