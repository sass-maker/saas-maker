import { hostedViews } from "../hosted-views.js";
import { presentTools, resolveMessage } from "../tool-views.js";
import assert from "node:assert/strict";
import test from "node:test";

import { HOSTED_ROUTES, hostedRoute, oauthResource } from "../hosted.js";
import { PRODUCTION_AUTH0_ISSUER, runProductionMonitor } from "../monitor.js";

const protocolVersion = "2025-11-25";
const protectedPrefix = "/.well-known/oauth-protected-resource";
const animeNativeUrl = "https://anime.significanthobbies.com/api/mcp";
const saasMakerFirstPartyUrl = "https://sassmaker.com/mcp";

function responseJson(
  value: unknown,
  status = 200,
  noStore = true,
  extraHeaders: HeadersInit = {},
): Response {
  const headers = new Headers(extraHeaders);
  if (noStore) headers.set("Cache-Control", "no-store");
  return Response.json(value, {
    status,
    headers,
  });
}

function authorizationServerMetadata(): Record<string, unknown> {
  return {
    issuer: PRODUCTION_AUTH0_ISSUER,
    authorization_endpoint: `${PRODUCTION_AUTH0_ISSUER}authorize`,
    token_endpoint: `${PRODUCTION_AUTH0_ISSUER}oauth/token`,
    registration_endpoint: `${PRODUCTION_AUTH0_ISSUER}oidc/register`,
    jwks_uri: `${PRODUCTION_AUTH0_ISSUER}.well-known/jwks.json`,
    client_id_metadata_document_supported: true,
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: ["authorization_code", "refresh_token"],
  };
}

const productionFetch: typeof fetch = async (input, init) => {
  const request = input instanceof Request ? input : new Request(input, init);
  const url = new URL(request.url);
  if (url.pathname === "/health") {
    return responseJson({ ok: true, service: "fleet-chatgpt-connections" }, 200, false);
  }
  if (url.pathname === "/.well-known/oauth-authorization-server") {
    return responseJson(authorizationServerMetadata());
  }
  if (url.pathname.startsWith(`${protectedPrefix}/`)) {
    const path = url.pathname.slice(protectedPrefix.length);
    const route = hostedRoute(path, url.hostname);
    if (!route || route.audience !== "personal") return responseJson({ error: "not_found" }, 404);
    return responseJson({
      resource: oauthResource(route, `${url.origin}${path}`),
      authorization_servers: [PRODUCTION_AUTH0_ISSUER],
      scopes_supported: route.writeScope ? [route.scope, route.writeScope] : [route.scope],
      bearer_methods_supported: ["header"],
    });
  }
  if (url.href === animeNativeUrl) {
    assert.equal(request.headers.has("authorization"), false);
    assert.equal(request.headers.has("cookie"), false);
    const message = await request.json() as { id: number; method: string; params: unknown };
    assert.equal(message.method, "tools/call");
    assert.deepEqual(message.params, { name: "search_anime", arguments: { pagesize: 1, offset: 0 } });
    return responseJson({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        content: [{ type: "text", text: "test result" }],
        structuredContent: {
          schemaVersion: "1",
          ok: true,
          tool: "search_anime",
          data: { filteredList: [{ mal_id: 1, title: "must-never-enter-receipt" }], totalFiltered: 10 },
        },
      },
    });
  }
  const route = url.href === saasMakerFirstPartyUrl
    ? HOSTED_ROUTES["/saas-maker/mcp"]
    : hostedRoute(url.pathname, url.hostname);
  if (url.href === saasMakerFirstPartyUrl) {
    assert.equal(request.headers.has("authorization"), false);
    assert.equal(request.headers.has("cookie"), false);
  }
  if (!route) return responseJson({ error: "not_found" }, 404);
  if (route.audience === "personal" && !request.headers.has("authorization")) {
    const resourceMetadata = `${url.origin}${protectedPrefix}${url.pathname}`;
    return responseJson({ jsonrpc: "2.0", error: { code: -32000 }, id: null }, 401, true, {
      "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadata}", scope="${route.writeScope && !route.preserveLegacyReads ? `${route.scope} ${route.writeScope}` : route.scope}"`,
    });
  }
  const message = await request.json() as { id: number; method: string; params?: Record<string, unknown> };
  if (message.method === "initialize") {
    return responseJson({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: route.kind === "adapter" ? route.app.serverName : route.serverName, version: "0.1.0" },
      },
    });
  }
  if (message.method === "tools/list") {
    return responseJson({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: presentTools(hostedViews(route.id) ?? {}, (route.kind === "adapter" ? Object.keys(route.app.tools) : [...(route.allowedTools ?? [])]).map((name) => ({
          name,
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true, destructiveHint: false },
          securitySchemes: [{ type: "noauth" }],
        }))),
      },
    });
  }
  const params = (resolveMessage(hostedViews(route.id) ?? {}, message)?.params ?? message.params ?? {}) as Record<string, unknown>;
  const name = typeof params.name === "string" ? params.name : "";
  if (name.startsWith("delete_")) {
    return responseJson({
      jsonrpc: "2.0",
      id: message.id,
      result: { isError: true, content: [{ type: "text", text: "tool not found" }] },
    });
  }
  const toolArguments = params.arguments && typeof params.arguments === "object" &&
      !Array.isArray(params.arguments)
    ? params.arguments as Record<string, unknown>
    : {};
  const requestedLimit = typeof toolArguments.pagesize === "number"
    ? toolArguments.pagesize
    : typeof toolArguments.limit === "number"
      ? toolArguments.limit
      : 1;
  if (route.id === "anime-list" && request.headers.has("authorization")) {
    assert.equal(name, "get_watchlist");
    assert.equal(toolArguments.media_type, "anime");
    assert.equal(toolArguments.view, "compact");
  }
  const requestedOffset = typeof toolArguments.offset === "number" ? toolArguments.offset : 0;
  const total = 10;
  const items = Array.from(
    { length: Math.max(0, Math.min(requestedLimit, total - requestedOffset)) },
    (_, index) => ({ id: `${route.id}-${requestedOffset + index}` }),
  );
  const nextOffset = requestedOffset + items.length < total
    ? requestedOffset + items.length
    : null;
  return responseJson({
    jsonrpc: "2.0",
    id: message.id,
    result: {
      content: [{ type: "text", text: "test result" }],
      structuredContent: {
        schemaVersion: "1",
        ok: true,
        tool: name,
        ...(route.id === "anime-list-public" || (route.id === "anime-list" && name !== "get_watchlist")
          ? { data: { filteredList: items, totalFiltered: total } }
          : { items, total, nextOffset, hasMore: nextOffset !== null }),
        truncated: nextOffset !== null,
      },
    },
  });
};

test("production monitor retains only redacted contract evidence", async () => {
  const receipt = await runProductionMonitor({
    fetchImpl: productionFetch,
    includePrepared: true,
    now: () => new Date("2026-08-12T00:00:00.000Z"),
  });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.summary, { passed: 79, failed: 0, skipped: 7, total: 86 });
  assert.equal(receipt.checks.filter(({ plugin, status, skipReason }) =>
    plugin === "saas-maker" && status === "skipped" && skipReason === "prepared_endpoint_withheld").length, 7);
  assert.equal(receipt.checkedAt, "2026-08-12T00:00:00.000Z");
  const serialized = JSON.stringify(receipt);
  assert.equal(serialized.includes("must-never-enter-receipt"), false);
  assert.equal(serialized.includes("password"), false);
  assert.equal(receipt.checks.filter(({ id }) => id === "representative-read").length, 9);
  assert.equal(receipt.checks.filter(({ id }) => id === "pagination").length, 8);
  assert.equal(receipt.checks.filter(({ id }) => id === "oauth-resource").length, 3);
  assert.equal(receipt.checks.filter(({ id }) => id === "host-isolation").length, 12);
});

test("production monitor excludes prepared routes until activation", async () => {
  const receipt = await runProductionMonitor({ fetchImpl: productionFetch });
  assert.deepEqual(receipt.summary, { passed: 66, failed: 0, skipped: 0, total: 66 });
  assert.deepEqual(
    receipt.checks.filter(({ plugin }) => plugin === "saas-maker").map(({ id, status }) => [id, status]),
    [
      ["first-party-initialize", "passed"],
      ["first-party-pagination", "passed"],
      ["first-party-representative-read", "passed"],
      ["first-party-tools-readonly", "passed"],
    ],
  );
  assert.equal(receipt.checks.filter(({ id }) => id === "representative-read").length, 6);
  assert.equal(receipt.checks.filter(({ id }) => id === "pagination").length, 6);
  assert.equal(receipt.checks.filter(({ id }) => id === "host-isolation").length, 9);
  assert.equal(receipt.checks.filter(({ id }) => id === "oauth-resource").length, 3);
});

test("production monitor can verify private collection pagination without retaining bearers", async () => {
  const receipt = await runProductionMonitor({
    fetchImpl: productionFetch,
    personalAuthorizations: {
      calorie: "Bearer calorie-private-monitor-secret",
      "anime-list": "Bearer anime-private-monitor-secret",
    },
  });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.summary, { passed: 68, failed: 0, skipped: 0, total: 68 });
  assert.equal(receipt.checks.filter(({ id }) => id === "authenticated-pagination").length, 2);
  const serialized = JSON.stringify(receipt);
  assert.equal(serialized.includes("private-monitor-secret"), false);
  assert.equal(serialized.includes("Bearer"), false);
});

test("production monitor reports stable failures without retaining response bodies", async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === HOSTED_ROUTES["/starboard/mcp"]!.hosts[0] && url.pathname === "/health") {
      return new Response("upstream secret body", { status: 503 });
    }
    return productionFetch(input, init);
  };
  const receipt = await runProductionMonitor({ fetchImpl });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.summary.failed, 1);
  const failure = receipt.checks.find(({ plugin, id }) => plugin === "starboard" && id === "health");
  assert.deepEqual(failure, {
    id: "health",
    plugin: "starboard",
    status: "failed",
    errorCode: "health_status_invalid",
  });
  assert.equal(JSON.stringify(receipt).includes("upstream secret body"), false);
});

test("production monitor requires exact public tool-catalog parity", async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === HOSTED_ROUTES["/starboard/mcp"]!.hosts[0] && request.method === "POST") {
      const message = await request.clone().json() as { id: number; method: string };
      if (message.method === "tools/list") {
        return responseJson({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            tools: [{
              inputSchema: { type: "object" },
              name: "search_repositories",
              annotations: { readOnlyHint: true, destructiveHint: false },
              securitySchemes: [{ type: "noauth" }],
            }],
          },
        });
      }
    }
    return productionFetch(request);
  };
  const receipt = await runProductionMonitor({ fetchImpl });
  const failure = receipt.checks.find(({ plugin, id }) => plugin === "starboard" && id === "tools-readonly");
  assert.equal(failure?.errorCode, "tool_catalog_parity_invalid");
});

/**
 * Serves Significant Hobbies' pagination tool from a dataset of `total` items,
 * honouring limit/offset exactly. Every other route keeps the normal stub.
 */
function smallDatasetFetch(total: number): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === HOSTED_ROUTES["/significant-hobbies/mcp"]!.hosts[0] && request.method === "POST") {
      const message = await request.clone().json() as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: { search: { limit?: number; offset?: number } } };
      };
      if (message.method === "tools/call" && message.params?.name === "explore_timelines") {
        const offset = message.params.arguments?.search.offset ?? 0;
        const limit = message.params.arguments?.search.limit ?? 2;
        const items = Array.from(
          { length: Math.max(0, Math.min(limit, total - offset)) },
          (_, index) => ({ id: `timeline-${offset + index}` }),
        );
        const nextOffset = offset + items.length < total ? offset + items.length : null;
        return responseJson({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: "test result" }],
            structuredContent: {
              schemaVersion: "1",
              ok: true,
              tool: "search_public_timelines",
              items,
              total,
              nextOffset,
              hasMore: nextOffset !== null,
              truncated: nextOffset !== null,
            },
          },
        });
      }
    }
    return productionFetch(request);
  };
}

function oddFoodDatasetFetch(total: number): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const route = hostedRoute(url.pathname, url.hostname);
    if (route?.id === "techdata" && request.method === "POST") {
      assert.equal(request.headers.get("X-Fleet-QA"), "1");
      const message = await request.clone().json() as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: { products?: { limit?: number; offset?: number } } };
      };
      if (message.method === "tools/call" && message.params?.name === "explore_food" && message.params.arguments?.products) {
        const offset = message.params.arguments.products.offset ?? 0;
        const limit = message.params.arguments.products.limit ?? 2;
        assert.equal(offset % limit, 0);
        const items = Array.from(
          { length: Math.max(0, Math.min(limit, total - offset)) },
          (_, index) => ({ id: `food-${offset + index}` }),
        );
        const nextOffset = offset + items.length < total ? offset + items.length : null;
        return responseJson({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: "test result" }],
            structuredContent: {
            schemaVersion: "1", ok: true, tool: "search_food_products", items, total,
            nextOffset, hasMore: nextOffset !== null, truncated: nextOffset !== null,
          } },
        });
      }
    }
    return productionFetch(request);
  };
}

test("secretless TechData route is monitored and probes aligned offsets across an odd total", async () => {
  assert.equal(HOSTED_ROUTES["/techdata/mcp"]!.challengeSecret, undefined);
  const receipt = await runProductionMonitor({ fetchImpl: oddFoodDatasetFetch(51) });
  const pagination = receipt.checks.find(({ plugin, id }) => plugin === "techdata" && id === "pagination");
  assert.equal(pagination?.status, "passed");
  assert.deepEqual(pagination?.evidence, { httpStatus: 200, toolName: "search_food_products", pageSize: 2, total: 51, pagesChecked: 3 });
});

test("TechData collection checks fail independently on an empty upstream result", async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (hostedRoute(url.pathname, url.hostname)?.id === "techdata" && request.method === "POST") {
      const message = await request.clone().json() as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: { episodes?: object } };
      };
      if (message.method === "tools/call" && message.params?.name === "explore_podcasts" && message.params.arguments?.episodes) {
        return responseJson({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: "test result" }],
            structuredContent: {
            schemaVersion: "1", ok: true, tool: "search_podcast_episodes", items: [], total: 0,
          } },
        });
      }
    }
    return productionFetch(request);
  };
  const receipt = await runProductionMonitor({ fetchImpl });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.summary.failed, 1);
  const techdata = receipt.checks.filter((check) => check.plugin === "techdata");
  assert.deepEqual(techdata.find((check) => check.id === "podcast-episodes-read"), {
    id: "podcast-episodes-read", plugin: "techdata", status: "failed", errorCode: "tool_call_empty",
  });
  for (const [id, toolName] of [
    ["nomad-read", "search_nomad_places"],
    ["product-hunt-read", "get_product_hunt_product"],
    ["research-papers-read", "search_public_papers"],
  ]) {
    const check = techdata.find((item) => item.id === id);
    assert.equal(check?.status, "passed");
    assert.equal(check?.evidence?.toolName, toolName);
    assert.equal(check?.evidence?.itemCount, 1);
  }
});

test("a live dataset too small for three pages skips pagination instead of failing", async () => {
  const receipt = await runProductionMonitor({ fetchImpl: smallDatasetFetch(3) });
  const check = receipt.checks.find(
    ({ plugin, id }) => plugin === "significant-hobbies" && id === "pagination",
  );
  assert.deepEqual(check, {
    id: "pagination",
    plugin: "significant-hobbies",
    status: "skipped",
    skipReason: "pagination_dataset_too_small",
  });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.summary, { passed: 65, failed: 0, skipped: 1, total: 66 });
});

test("an empty live dataset skips pagination instead of failing", async () => {
  const receipt = await runProductionMonitor({ fetchImpl: smallDatasetFetch(0) });
  const check = receipt.checks.find(
    ({ plugin, id }) => plugin === "significant-hobbies" && id === "pagination",
  );
  assert.equal(check?.status, "skipped");
  assert.equal(check?.skipReason, "pagination_dataset_too_small");
  assert.equal(receipt.ok, true);
});

test("a broken pagination call still fails even though small datasets skip", async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === HOSTED_ROUTES["/significant-hobbies/mcp"]!.hosts[0] && request.method === "POST") {
      const message = await request.clone().json() as {
        id: number;
        method: string;
        params?: { name?: string };
      };
      if (message.method === "tools/call" && message.params?.name === "explore_timelines") {
        return responseJson({
          jsonrpc: "2.0",
          id: message.id,
          result: { isError: true, content: [{ type: "text", text: "upstream unavailable" }] },
        });
      }
    }
    return productionFetch(request);
  };
  const receipt = await runProductionMonitor({ fetchImpl });
  const failure = receipt.checks.find(
    ({ plugin, id }) => plugin === "significant-hobbies" && id === "pagination",
  );
  assert.equal(failure?.status, "failed");
  assert.equal(failure?.errorCode, "pagination_call_failed");
  assert.equal(receipt.ok, false);
});

test("a large dataset that ignores the limit argument still fails", async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === HOSTED_ROUTES["/significant-hobbies/mcp"]!.hosts[0] && request.method === "POST") {
      const message = await request.clone().json() as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: { search: { limit?: number; offset?: number } } };
      };
      if (message.method === "tools/call" && message.params?.name === "explore_timelines") {
        const offset = message.params.arguments?.search.offset ?? 0;
        return responseJson({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: "test result" }],
            structuredContent: {
              schemaVersion: "1",
              ok: true,
              tool: "search_public_timelines",
              // Ignores `limit` and returns a single item per page.
              items: [{ id: `timeline-${offset}` }],
              total: 10,
              nextOffset: offset + 1,
              hasMore: true,
              truncated: true,
            },
          },
        });
      }
    }
    return productionFetch(request);
  };
  const receipt = await runProductionMonitor({ fetchImpl });
  const failure = receipt.checks.find(
    ({ plugin, id }) => plugin === "significant-hobbies" && id === "pagination",
  );
  assert.equal(failure?.status, "failed");
  assert.equal(failure?.errorCode, "pagination_page_size_invalid");
  assert.equal(receipt.ok, false);
});

test("production monitor rejects pagination totals that change between pages", async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === HOSTED_ROUTES["/significant-hobbies/mcp"]!.hosts[0] && request.method === "POST") {
      const message = await request.clone().json() as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: { search: { limit?: number; offset?: number } } };
      };
      if (message.method === "tools/call" && message.params?.name === "explore_timelines") {
        const offset = message.params.arguments?.search.offset ?? 0;
        const limit = message.params.arguments?.search.limit ?? 2;
        const total = offset === 0 ? 10 : 10 + offset;
        return responseJson({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: "test result" }],
            structuredContent: {
              schemaVersion: "1",
              ok: true,
              tool: "search_public_timelines",
              items: Array.from({ length: limit }, (_, index) => ({ id: `timeline-${offset + index}` })),
              total,
              nextOffset: offset + limit < total ? offset + limit : null,
              hasMore: offset + limit < total,
              truncated: offset + limit < total,
            },
          },
        });
      }
    }
    return productionFetch(request);
  };
  const receipt = await runProductionMonitor({ fetchImpl });
  const failure = receipt.checks.find(
    ({ plugin, id }) => plugin === "significant-hobbies" && id === "pagination",
  );
  assert.equal(failure?.errorCode, "pagination_total_unstable");
});


test("production monitor fails if an installed High Signal brief method breaks", async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const message = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    if (url.hostname === "mcp.highsignal.app" && message.method === "tools/call" && message.params?.name === "read_brief" && message.params.arguments?.edition) {
      return responseJson({ jsonrpc: "2.0", id: message.id, result: { isError: true, content: [{ type: "text", text: "Tool not found" }] } });
    }
    return productionFetch(input, init);
  };
  const receipt = await runProductionMonitor({ fetchImpl });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.checks.find(check => check.plugin === "high-signal" && check.id === "representative-read")?.status, "failed");
});

test("a native Anime List tool failure fails the monitor even when gateway OAuth is healthy", async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url !== animeNativeUrl) return productionFetch(request);
    return responseJson({
      jsonrpc: "2.0",
      id: 3,
      result: { isError: true, structuredContent: { ok: false, error: { code: "not_found" } } },
    });
  };
  const receipt = await runProductionMonitor({ fetchImpl });
  assert.equal(receipt.ok, false);
  const anime = receipt.checks.filter(({ plugin }) => plugin === "anime-list");
  assert.equal(anime.find(({ id }) => id === "oauth-challenge")?.status, "passed");
  assert.deepEqual(anime.find(({ id }) => id === "native-public-read"), {
    id: "native-public-read",
    plugin: "anime-list",
    status: "failed",
    errorCode: "tool_call_failed",
  });
});

test("the first-party SaaS Maker endpoint fails the default monitor when its proxy is unavailable", async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url !== saasMakerFirstPartyUrl) return productionFetch(request);
    return responseJson({ error: "gateway-private-detail" }, 502);
  };

  const receipt = await runProductionMonitor({ fetchImpl });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.summary.failed, 4);
  const failures = receipt.checks.filter(({ status }) => status === "failed");
  assert.ok(failures.every(({ id, plugin }) => plugin === "saas-maker" && id.startsWith("first-party-")));
  assert.equal(JSON.stringify(receipt).includes("gateway-private-detail"), false);
});

test("the monitor flags an Anime List resource missing delegated write capability", async () => {
  const receipt = await runProductionMonitor({ fetchImpl: async (input, init) => {
    const request = new Request(input, init);
    if (request.url === "https://anime-mcp.significanthobbies.com/.well-known/oauth-protected-resource/anime-list/mcp") {
      const response = await productionFetch(request);
      const metadata = await response.json() as Record<string, unknown>;
      return responseJson({ ...metadata, scopes_supported: ["anime-list.read"] });
    }
    return productionFetch(request);
  } });
  assert.deepEqual(receipt.checks.find((check) => check.plugin === "anime-list" && check.id === "oauth-resource"), {
    id: "oauth-resource", plugin: "anime-list", status: "failed", errorCode: "resource_contract_invalid",
  });
});


test("monitor accepts staged Calorie reads only when the configured write activation is absent", async () => {
  const readStage: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url === "https://calorie-mcp.significanthobbies.com/.well-known/oauth-protected-resource/calorie/mcp") {
      const response = await productionFetch(request);
      const metadata = await response.json() as Record<string, unknown>;
      return responseJson({ ...metadata, scopes_supported: ["calorie.read"] });
    }
    return productionFetch(request);
  };
  const writeProducts = ["anchor", "anime-list", "swe-interview-prep"];
  const staged = await runProductionMonitor({ fetchImpl: readStage, writeProducts });
  assert.equal(staged.checks.find((check) => check.plugin === "calorie" && check.id === "oauth-resource")?.status, "passed");
  const active = await runProductionMonitor({ fetchImpl: readStage, writeProducts: [...writeProducts, "calorie"] });
  assert.equal(active.checks.find((check) => check.plugin === "calorie" && check.id === "oauth-resource")?.status, "failed");
});


const directOAuthFixtures = [
  { url: "https://mcp.significanthobbies.com/anchor/mcp", issuer: PRODUCTION_AUTH0_ISSUER,
    scopes: ["anchor.read"], challengeScopes: ["anchor.read"] },
  { url: "https://mcp.sassmaker.com/fleet-owner/mcp", issuer: PRODUCTION_AUTH0_ISSUER,
    scopes: ["fleet-owner.read"], challengeScopes: ["fleet-owner.read"] },
  { url: "https://mail.significanthobbies.com/mcp", issuer: "https://mail.significanthobbies.com",
    scopes: ["mail:read", "mail:send"], challengeScopes: ["mail:read", "mail:send"] },
  { url: "https://rolepatch.com/api/mcp", issuer: "https://rolepatch.com/api/auth",
    scopes: ["resume", "profile:read", "profile:write", "answers:sensitive", "applications:read", "applications:write",
      "materials:read", "materials:write", "resume:generate", "offline_access"], challengeScopes: ["resume", "offline_access"] },
];
const rolePatchDirectTools = [
  "rolepatch_resume_profiles", "rolepatch_resolve_job", "rolepatch_tailor_resume",
  "rolepatch_render_resume_pdf", "rolepatch_check_keywords", "rolepatch_applications_list",
  "rolepatch_applications_get", "rolepatch_applications_create", "rolepatch_applications_update",
  "rolepatch_applications_delete", "rolepatch_applications_bulk_upsert", "rolepatch_application_events_list",
  "rolepatch_application_events_add", "rolepatch_materials_list", "rolepatch_materials_get",
  "rolepatch_materials_upsert", "rolepatch_materials_delete", "rolepatch_profiles_list",
  "rolepatch_profiles_get", "rolepatch_profiles_create", "rolepatch_profiles_update",
  "rolepatch_profiles_archive", "rolepatch_career_records_list", "rolepatch_career_records_get",
  "rolepatch_career_records_upsert", "rolepatch_career_records_bulk_upsert", "rolepatch_career_records_delete",
  "rolepatch_generate_resume", "rolepatch_resume_versions_list", "rolepatch_resume_versions_get",
  "rolepatch_resume_versions_save", "rolepatch_resume_versions_update", "rolepatch_resume_versions_archive",
];
const highSignalDirectTools = [
  "get_daily_brief", "list_news", "get_news", "get_signal", "get_daily_dump",
  "get_source_coverage", "search_signals", "browse_source", "get_track_record", "get_entity",
];

const directProductionFetch: typeof fetch = async (input, init) => {
  const req = input instanceof Request ? input : new Request(input, init);
  const url = new URL(req.url);
  const oauth = directOAuthFixtures.find(fixture => {
    const resource = new URL(fixture.url);
    return url.origin === resource.origin &&
      [resource.pathname, protectedPrefix + resource.pathname,
        "/.well-known/oauth-authorization-server" + (resource.hostname === "rolepatch.com" ? "/api/auth" : "")].includes(url.pathname);
  });
  const highSignal = url.href === "https://api.highsignal.app/mcp";
  const appHealth = url.href === "https://health.sassmaker.com/v1/mcp";
  if (!oauth && !highSignal && !appHealth) return productionFetch(req);
  assert.equal(req.headers.has("authorization"), false);
  assert.equal(req.headers.has("cookie"), false);
  if (oauth && req.method === "GET") {
    if (url.pathname.startsWith(protectedPrefix)) {
      return responseJson({ resource: oauth.url, authorization_servers: [oauth.issuer],
        scopes_supported: oauth.scopes, bearer_methods_supported: ["header"] });
    }
    const oauthBase = oauth.issuer === PRODUCTION_AUTH0_ISSUER ? oauth.issuer.replace(/\/$/, "") :
      oauth.issuer === "https://rolepatch.com/api/auth" ? oauth.issuer + "/oauth2" : oauth.issuer + "/oauth";
    return responseJson({ issuer: oauth.issuer, authorization_endpoint: oauthBase + "/authorize",
      token_endpoint: oauthBase + (oauth.issuer === PRODUCTION_AUTH0_ISSUER ? "/oauth/token" : "/token"), grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"] });
  }
  const message = await req.json() as { id: number; method: string; params: Record<string, unknown> };
  if (appHealth) return responseJson({ error: "auth_required" }, 401);
  const rolePatch = oauth?.url === "https://rolepatch.com/api/mcp";
  const negotiated = rolePatch ? "2025-06-18" : protocolVersion;
  assert.equal(req.headers.get("Mcp-Protocol-Version"), negotiated);
  if (oauth && (!rolePatch || message.method === "tools/call")) {
    if (rolePatch) assert.deepEqual(message.params, { name: "rolepatch_resume_profiles", arguments: {} });
    const endpoint = new URL(oauth.url);
    return responseJson({ error: "auth_required" }, 401, true, {
      "WWW-Authenticate": 'Bearer resource_metadata="' + endpoint.origin + protectedPrefix + endpoint.pathname +
        '", scope="' + oauth.challengeScopes.join(" ") + '"',
    });
  }
  const result = message.method === "initialize" ? {
    protocolVersion: negotiated,
    capabilities: { tools: {} },
    serverInfo: { name: rolePatch ? "rolepatch-resume" : "high-signal", version: "1" },
  } : message.method === "tools/list" ? {
    tools: rolePatch ? rolePatchDirectTools.map(name => ({ name, inputSchema: { type: "object" } })) :
      highSignalDirectTools.map(name => ({ name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true, destructiveHint: false } })),
  } : {
    content: [{ type: "text", text: "Coverage available" }],
    structuredContent: { schemaVersion: "2", tool: "get_source_coverage",
      data: { sources: [{ id: "hackernews", runStatus: "success_with_data", detail: "must-not-publish" }] } },
  };
  if (message.method === "initialize") assert.equal(message.params.protocolVersion, negotiated);
  if (highSignal && message.method === "tools/call") {
    assert.deepEqual(message.params, { name: "get_source_coverage", arguments: { samples: 0 } });
  }
  const payload = { jsonrpc: "2.0", id: message.id, result };
  return highSignal
    ? new Response("event: message\ndata: " + JSON.stringify(payload) + "\n\n",
      { headers: { "content-type": "text/event-stream" } })
    : responseJson(payload);
};

test("daily monitor includes direct OAuth boundaries and native MCP protocol checks", async () => {
  const receipt = await runProductionMonitor({ fetchImpl: directProductionFetch, includeDirect: true });
  assert.deepEqual(receipt.summary, { passed: 84, failed: 0, skipped: 0, total: 84 });
  assert.equal(receipt.checks.filter(check => check.id.startsWith("direct-")).length, 18);
  assert.deepEqual(receipt.checks.filter(check => check.plugin === "rolepatch").map(check => check.id), [
    "direct-initialize", "direct-oauth-challenge", "direct-oauth-resource", "direct-oauth-server", "direct-tools-catalog",
  ]);
  assert.equal(receipt.checks.some(check => check.id === "authenticated-pagination"), false);
  assert.equal(JSON.stringify(receipt).includes("must-not-publish"), false);
});

test("direct monitor fails an exposed auth boundary, broken discovery, or an unusable public tool", async () => {
  const receipt = await runProductionMonitor({ includeDirect: true, fetchImpl: async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.href === "https://health.sassmaker.com/v1/mcp") return responseJson({ ok: true });
    if (url.href === "https://mail.significanthobbies.com/.well-known/oauth-protected-resource/mcp") {
      return responseJson({ resource: "https://mail.significanthobbies.com/mcp",
        authorization_servers: ["https://example.com"], scopes_supported: ["mail:read", "mail:send"],
        bearer_methods_supported: ["header"] });
    }
    if (url.href === "https://api.highsignal.app/mcp" && (await req.clone().json() as { method: string }).method === "tools/call") {
      return new Response('event: message\ndata: {"jsonrpc":"2.0","id":3,"result":{"isError":true}}\n\n',
        { headers: { "content-type": "text/event-stream" } });
    }
    return directProductionFetch(req);
  } });
  assert.equal(receipt.ok, false);
  assert.deepEqual(receipt.checks.filter(check => check.status === "failed").map(({ plugin, id }) => [plugin, id]), [
    ["app-health-core", "direct-auth-boundary"],
    ["domain-inbox", "direct-oauth-resource"],
    ["high-signal-native", "direct-representative-read"],
  ]);
});


test("direct discovery rejects misleading, ambiguous or incomplete OAuth metadata", async () => {
  for (const challenge of [
    'Bearer resource_metadata="https://example.com", x_resource_metadata="https://mail.significanthobbies.com/.well-known/oauth-protected-resource/mcp", scope="mail:read mail:send"',
    'Bearer resource_metadata="https://mail.significanthobbies.com/.well-known/oauth-protected-resource/mcp", resource_metadata="https://example.com", scope="mail:read mail:send"',
  ]) {
    const receipt = await runProductionMonitor({ includeDirect: true, fetchImpl: async (input, init) => {
      const req = new Request(input, init);
      if (req.url === "https://mail.significanthobbies.com/mcp") {
        return responseJson({}, 401, true, { "WWW-Authenticate": challenge });
      }
      if (req.url === "https://mail.significanthobbies.com/.well-known/oauth-authorization-server") {
        return responseJson({ issuer: "https://mail.significanthobbies.com", authorization_endpoint: "https://example.com/authorize",
          grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"] });
      }
      return directProductionFetch(req);
    } });
    const mail = receipt.checks.filter(check => check.plugin === "domain-inbox");
    assert.equal(mail.find(check => check.id === "direct-oauth-challenge")?.status, "failed");
    assert.equal(mail.find(check => check.id === "direct-oauth-server")?.status, "failed");
    assert.equal(mail.find(check => check.id === "direct-oauth-resource")?.status, "passed");
  }
});

test("direct native MCP schemas reject partial catalogs and invalid tool results", async () => {
  const receipt = await runProductionMonitor({ includeDirect: true, fetchImpl: async (input, init) => {
    const req = new Request(input, init);
    if (req.url !== "https://api.highsignal.app/mcp" && req.url !== "https://rolepatch.com/api/mcp") {
      return directProductionFetch(req);
    }
    const message = await req.clone().json() as { id: number; method: string };
    if (req.url === "https://rolepatch.com/api/mcp" && message.method === "tools/list") {
      return responseJson({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "rolepatch_resume_profiles" }] } });
    }
    if (req.url === "https://api.highsignal.app/mcp" && message.method === "tools/list") {
      return responseJson({ jsonrpc: "2.0", id: message.id, result: {
        tools: highSignalDirectTools.map(name => ({ name, inputSchema: { type: "object" }, annotations: {
          readOnlyHint: true, destructiveHint: false,
        } })),
        nextCursor: "unchecked-tools",
      } });
    }
    if (req.url === "https://api.highsignal.app/mcp" && message.method === "tools/call") {
      return responseJson({ jsonrpc: "2.0", id: message.id, result: {
        structuredContent: { schemaVersion: "2", tool: "get_source_coverage", data: { sources: [{}] } },
      } });
    }
    return directProductionFetch(req);
  } });
  assert.deepEqual(receipt.checks.filter(check => check.status === "failed").map(({ plugin, id, errorCode }) =>
    [plugin, id, errorCode]), [
    ["high-signal-native", "direct-representative-read", "direct_rpc_result_invalid"],
    ["high-signal-native", "direct-tools-read", "tool_catalog_parity_invalid"],
    ["rolepatch", "direct-tools-catalog", "direct_rpc_result_invalid"],
  ]);
});

test("direct native stream checks discard an unterminated event and reject invalid coverage records", async () => {
  const receipt = await runProductionMonitor({ includeDirect: true, fetchImpl: async (input, init) => {
    const req = new Request(input, init);
    if (req.url !== "https://api.highsignal.app/mcp") return directProductionFetch(req);
    const message = await req.clone().json() as { id: number; method: string };
    if (message.method === "initialize") {
      return new Response('event: message\ndata: ' + JSON.stringify({ jsonrpc: "2.0", id: message.id,
        result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "high-signal", version: "1" } } }),
        { headers: { "content-type": "text/event-stream" } });
    }
    if (message.method === "tools/call") {
      return responseJson({ jsonrpc: "2.0", id: message.id, result: {
        content: [{ type: "text", text: "bad data" }],
        structuredContent: { schemaVersion: "2", tool: "get_source_coverage", data: { sources: [null] } },
      } });
    }
    return directProductionFetch(req);
  } });
  assert.deepEqual(receipt.checks.filter(check => check.status === "failed").map(({ plugin, id, errorCode }) =>
    [plugin, id, errorCode]), [
    ["high-signal-native", "direct-initialize", "direct_rpc_sse_invalid"],
    ["high-signal-native", "direct-representative-read", "tool_call_contract_invalid"],
  ]);
});


test("branded OAuth and first-party catalogs reject incomplete discovery and continuation", async () => {
  const receipt = await runProductionMonitor({ fetchImpl: async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === "calorie-mcp.significanthobbies.com" && url.pathname === "/calorie/mcp") {
      return responseJson({}, 401, true, {
        "WWW-Authenticate": 'Basic x_resource_metadata="https://calorie-mcp.significanthobbies.com/.well-known/oauth-protected-resource/calorie/mcp", x_scope="calorie.read"',
      });
    }
    if (url.hostname === "calorie-mcp.significanthobbies.com" && url.pathname === "/.well-known/oauth-authorization-server") {
      return responseJson({ ...authorizationServerMetadata(), authorization_endpoint: PRODUCTION_AUTH0_ISSUER + "wrong" });
    }
    if (req.url === saasMakerFirstPartyUrl && (await req.clone().json() as {method:string}).method === "tools/list") {
      const response = await productionFetch(req);
      const payload = await response.json() as { result: Record<string, unknown> };
      return responseJson({ ...payload, result: { ...payload.result, nextCursor: "unchecked" } });
    }
    return productionFetch(req);
  } });
  assert.deepEqual(receipt.checks.filter(check => check.status === "failed").map(({ plugin, id }) => [plugin, id]), [
    ["calorie", "oauth-challenge"],
    ["calorie", "oauth-server"],
    ["saas-maker", "first-party-tools-readonly"],
  ]);
});

test("native MCP checks reject wrong envelopes, non-message SSE frames and blank coverage IDs", async () => {
  const receipt = await runProductionMonitor({ includeDirect: true, fetchImpl: async (input, init) => {
    const req = new Request(input, init);
    if (req.url === "https://rolepatch.com/api/mcp") {
      const message = await req.clone().json() as {id:number;method:string};
      if (message.method === "initialize") {
        return responseJson({ jsonrpc: "2.0", method: "initialize", id: message.id,
          result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "rolepatch-resume", version: "1" } } });
      }
    }
    if (req.url !== "https://api.highsignal.app/mcp") return directProductionFetch(req);
    const message = await req.clone().json() as { id: number; method: string };
    if (message.method === "initialize") {
      return new Response("event: error\ndata: " + JSON.stringify({ jsonrpc: "2.0", id: message.id,
        result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "high-signal", version: "1" } } }) + "\n\n",
        { headers: { "content-type": "text/event-stream" } });
    }
    if (message.method === "tools/call") {
      return responseJson({ jsonrpc: "2.0", id: message.id, result: {
        content: [{ type: "text", text: "bad identifier" }],
        structuredContent: { schemaVersion: "2", tool: "get_source_coverage", data: { sources: [{ id: " ", runStatus: "success_with_data" }] } },
      } });
    }
    return directProductionFetch(req);
  } });
  assert.deepEqual(receipt.checks.filter(check => check.status === "failed").map(({ plugin, id, errorCode }) =>
    [plugin, id, errorCode]), [
    ["high-signal-native", "direct-initialize", "direct_rpc_sse_invalid"],
    ["high-signal-native", "direct-representative-read", "tool_call_contract_invalid"],
    ["rolepatch", "direct-initialize", "direct_rpc_contract_invalid"],
  ]);
});

test("an expected active Fleet owner route disappearing remains an explicit production failure", async () => {
  const receipt = await runProductionMonitor({ includeDirect: true, fetchImpl: async (input, init) => {
    const req = new Request(input, init);
    if (new URL(req.url).hostname === "mcp.sassmaker.com") return responseJson({error:"not_found"}, 404);
    return directProductionFetch(req);
  } });
  assert.equal(receipt.summary.total, 84);
  assert.deepEqual(receipt.checks.filter(check => check.plugin === "fleet-owner").map(check => check.status),
    ["failed", "failed", "failed"]);
});

test("shared MCP probes require matching response IDs, strict envelopes and valid method results", async () => {
  const receipt = await runProductionMonitor({ fetchImpl: async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (req.method !== "POST" || (req.url !== "https://starboard-mcp.codevetter.com/starboard/mcp" && req.url !== saasMakerFirstPartyUrl)) {
      return productionFetch(req);
    }
    const message = await req.clone().json() as { id: number; method: string };
    const response = await productionFetch(req);
    const payload = await response.json() as { id: number; result: Record<string, unknown> };
    if (req.url === saasMakerFirstPartyUrl && message.method === "initialize") {
      return responseJson({ ...payload, result: { ...payload.result, capabilities: {} } });
    }
    if (url.hostname === "starboard-mcp.codevetter.com") {
      if (message.method === "initialize") return responseJson({ ...payload, id: 999 });
      if (message.method === "tools/list") return responseJson({ ...payload, method: "tools/list" });
      if ([3, 4, 7].includes(message.id)) return responseJson({ ...payload, id: 999 });
    }
    return responseJson(payload);
  } });
  assert.deepEqual(receipt.checks.filter(check => check.status === "failed").map(({ plugin, id, errorCode }) =>
    [plugin, id, errorCode]), [
    ["saas-maker", "first-party-initialize", "initialize_contract_invalid"],
    ["starboard", "initialize", "initialize_result_invalid"],
    ["starboard", "mutation-absence", "mutation_probe_result_invalid"],
    ["starboard", "pagination", "pagination_result_invalid"],
    ["starboard", "representative-read", "tool_call_result_invalid"],
    ["starboard", "tools-readonly", "tools_result_invalid"],
  ]);
});

test("RolePatch grouped discovery requires every operation and rejects mixed catalogs", async () => {
  const groups = {
  "rolepatch_resume_utilities": [
    "job",
    "keywords",
    "pdf"
  ],
  "rolepatch_read_career": [
    "profiles",
    "profile",
    "records",
    "record"
  ],
  "rolepatch_edit_career": [
    "create_profile",
    "update_profile",
    "archive_profile",
    "save_record",
    "import_records",
    "delete_record"
  ],
  "rolepatch_read_applications": [
    "applications",
    "application",
    "events"
  ],
  "rolepatch_edit_applications": [
    "create",
    "update",
    "delete",
    "import",
    "add_event"
  ],
  "rolepatch_read_materials": [
    "materials",
    "material",
    "versions",
    "version"
  ],
  "rolepatch_edit_materials": [
    "save_material",
    "delete_material",
    "save_version",
    "update_version",
    "archive_version"
  ]
};
  for (const scenario of ["complete","missing","mixed"]) {
    const receipt = await runProductionMonitor({ includeDirect:true, fetchImpl:async(input,init) => {
      const req = new Request(input,init);
      if (req.url === "https://rolepatch.com/api/mcp") {
        const message = await req.clone().json() as {id:number; method:string};
        if (message.method === "tools/list") {
          const tools = Object.entries(groups).map(([name, options]) => ({
            name, inputSchema:{type:"object",properties:Object.fromEntries(options.map(key => [key,{type:"object"}]))},
          }));
          if (scenario === "missing") delete tools[0]!.inputSchema.properties.job;
          const solo = ["rolepatch_resume_profiles","rolepatch_generate_resume","rolepatch_tailor_resume"];
          if (scenario === "mixed") solo.push("rolepatch_resolve_job");
          return responseJson({jsonrpc:"2.0",id:message.id,result:{tools:[
            ...tools,...solo.map(name => ({name,inputSchema:{type:"object"}})),
          ]}});
        }
      }
      return directProductionFetch(req);
    }});
    assert.equal(receipt.checks.find(c => c.plugin === "rolepatch" && c.id === "direct-tools-catalog")?.status,
      scenario === "complete" ? "passed" : "failed");
  }
});

test("RolePatch requires its exact public catalog without requiring account authorization", async () => {
  for (const names of [rolePatchDirectTools.slice(0, -1), [...rolePatchDirectTools.slice(0, -1), "unexpected_tool"], [...rolePatchDirectTools, "unexpected_tool"]]) {
    const receipt = await runProductionMonitor({ includeDirect: true, fetchImpl: async (input, init) => {
      const req = new Request(input, init);
      if (req.url === "https://rolepatch.com/api/mcp") {
        const message = await req.clone().json() as { id: number; method: string };
        if (message.method === "tools/list") return responseJson({ jsonrpc: "2.0", id: message.id,
          result: { tools: names.map(name => ({ name, inputSchema: { type: "object" } })) } });
      }
      return directProductionFetch(req);
    } });
    assert.deepEqual(receipt.checks.filter(check => check.status === "failed").map(({ plugin, id, errorCode }) =>
      [plugin, id, errorCode]), [["rolepatch", "direct-tools-catalog", "tool_catalog_parity_invalid"]]);
  }
});


test("Anchor direct monitoring follows staged read and explicitly activated iCloud write scopes", async () => {
  const base = ["anchor", "anime-list", "swe-interview-prep", "calorie", "anchor-icloud-read"];
  for (const writeEnabled of [false, true]) {
    const writeProducts = writeEnabled ? [...base, "anchor-icloud"] : base;
    const anchorUrl = "https://mcp.significanthobbies.com/anchor/mcp";
    const resourceUrl = "https://mcp.significanthobbies.com/.well-known/oauth-protected-resource/anchor/mcp";
    const receipt = await runProductionMonitor({ includeDirect: true, writeProducts, fetchImpl: async (input, init) => {
      const req = new Request(input, init);
      if (req.url === anchorUrl) return responseJson({}, 401, true, {
        "WWW-Authenticate": 'Bearer resource_metadata="' + resourceUrl + '", scope="anchor.read"',
      });
      if (req.url === resourceUrl) return responseJson({
        resource: anchorUrl, authorization_servers: [PRODUCTION_AUTH0_ISSUER],
        scopes_supported: writeEnabled ? ["anchor.read", "anchor.icloud.write"] : ["anchor.read"],
        bearer_methods_supported: ["header"],
      });
      return directProductionFetch(req);
    } });
    assert.equal(receipt.summary.total, 84);
    assert.deepEqual(receipt.checks.filter(check => check.plugin === "anchor").map(check => check.status),
      ["passed", "passed", "passed"]);
  }
});

test("monitor probes the discovered Starboard dialect and rejects mixed rollouts", async () => {
  const route = HOSTED_ROUTES["/starboard/mcp"]!;
  assert.ok(route.kind === "adapter");
  const tools = Object.keys(route.app.tools).map(name => ({
    name, inputSchema: {type:"object"}, securitySchemes:[{type:"noauth"}],
    annotations: { readOnlyHint:true, destructiveHint:false },
  }));
  for (const mode of ["legacy", "mixed"]) {
    const calls: string[] = [];
    const receipt = await runProductionMonitor({ fetchImpl: async (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).hostname === route.hosts[0] && req.method === "POST") {
        const msg = await req.clone().json() as {method:string;id:number;params:{name:string}};
        if (msg.method === "tools/list") {
          const partial = presentTools(hostedViews(route.id)!, tools.slice(0,1));
          return responseJson({jsonrpc:"2.0",id:msg.id,result:{
            tools: mode === "mixed" ? [...partial, ...tools.slice(1)] : tools,
          }});
        }
        if (msg.method === "tools/call") calls.push(msg.params.name);
      }
      return productionFetch(req);
    }});
    if (mode === "legacy") {
      assert.equal(receipt.ok,true);
      assert.ok(calls.includes("search_repositories"));
      assert.ok(!calls.includes("find_repositories"));
    } else assert.equal(receipt.checks.find(check => check.plugin === route.id &&
      check.id === "tools-readonly")?.errorCode, "tool_catalog_parity_invalid");
  }
});
