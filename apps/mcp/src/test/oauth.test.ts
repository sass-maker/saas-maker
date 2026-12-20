import assert from "node:assert/strict";
import test from "node:test";

import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWTVerifyGetKey,
} from "jose";

import { FLEET_OWNER_MCP_RESOURCE, FLEET_OWNER_MCP_SCOPE, PRIVATE_HOSTED_SCOPES, hostedRoute, requestHostedRoute } from "../hosted.js";
import {
  auth0Issuer,
  authorizeOAuthRequest,
  handleOAuthMetadataRequest,
  type HostedWorkerEnv,
  verifyAuth0AccessToken,
} from "../oauth.js";
import worker from "../worker-entry.js";
import { handleHostedRequest } from "../worker.js";

const issuer = "https://fleet-test.us.auth0.com/";
const ownerId = "google-oauth2|owner123456";
const resource = "https://mcp.significanthobbies.com/calorie/mcp";
const scope = "calorie.read";
const route = hostedRoute("/calorie/mcp")!;
const env = {
  AUTH0_ISSUER: issuer,
  AUTH0_OWNER_USER_ID: ownerId,
};

interface TokenOverrides {
  audience?: string | string[];
  expiresAt?: number;
  issuedAt?: number;
  issuer?: string;
  permissions?: string[];
  scope?: unknown;
  subject?: string;
}

async function signingFixture(): Promise<{
  getKey: JWTVerifyGetKey;
  publicJwk: Awaited<ReturnType<typeof exportJWK>>;
  token: (overrides?: TokenOverrides) => Promise<string>;
}> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const publicJwk = await exportJWK(publicKey);
  publicJwk.alg = "RS256";
  publicJwk.kid = "auth0-key";
  const getKey = createLocalJWKSet({ keys: [publicJwk] });
  return {
    getKey,
    publicJwk,
    async token(overrides = {}) {
      const now = Math.floor(Date.now() / 1000);
      const issuedAt = overrides.issuedAt ?? now;
      const payload: Record<string, unknown> = {
        permissions: overrides.permissions ?? [scope],
        ...(overrides.scope === undefined ? {} : { scope: overrides.scope }),
      };
      return new SignJWT(payload)
        .setProtectedHeader({ alg: "RS256", kid: "auth0-key", typ: "JWT" })
        .setIssuer(overrides.issuer ?? issuer)
        .setAudience(overrides.audience ?? resource)
        .setSubject(overrides.subject ?? ownerId)
        .setIssuedAt(issuedAt)
        .setExpirationTime(overrides.expiresAt ?? issuedAt + 300)
        .sign(privateKey);
    },
  };
}

test("Auth0 issuer accepts only the free hosted Auth0 tenant domain", () => {
  assert.equal(auth0Issuer(env), issuer);
  for (const value of [
    "http://fleet-test.us.auth0.com/",
    "https://auth.example.com",
    "https://fleet-test.us.auth0.com/path",
    "https://fleet-test.us.auth0.com:8443/",
  ]) {
    assert.throws(() => auth0Issuer({ AUTH0_ISSUER: value } as Pick<Env, "AUTH0_ISSUER">));
  }
});

test("federated Auth0 verification binds issuer, audience, Google subject, lifetime, and permission", async () => {
  const fixture = await signingFixture();
  const validToken = await fixture.token();
  const request = new Request("https://calorie-mcp.significanthobbies.com/calorie/mcp", {
    headers: { Authorization: `Bearer ${validToken}` },
  });
  const grant = await verifyAuth0AccessToken(validToken, request, route, env, fixture.getKey);
  assert.deepEqual(grant, {
    subject: ownerId,
    product: "calorie",
    resource,
    scope,
    scopes: [scope],
  });

  const now = Math.floor(Date.now() / 1000);
  for (const overrides of [
    { audience: "https://mcp.example/anime-list/mcp" },
    { issuer: "https://other.us.auth0.com/" },
    { subject: "auth0|not-google" },
    { permissions: ["anime-list.read"] },
    { expiresAt: now - 120 },
    { expiresAt: now + 7_200 },
  ] satisfies TokenOverrides[]) {
    await assert.rejects(
      verifyAuth0AccessToken(await fixture.token(overrides), request, route, env, fixture.getKey),
    );
  }

  const otherGoogle = await verifyAuth0AccessToken(
    await fixture.token({ subject: "google-oauth2|other123456" }),
    request,
    route,
    env,
    fixture.getKey,
  );
  assert.equal(otherGoogle.subject, "google-oauth2|other123456");
});

test("the deferred Setline route remains owner-only", async () => {
  const fixture = await signingFixture();
  const setlineRoute = hostedRoute("/setline/mcp")!;
  const setlineResource = "https://mcp.example/setline/mcp";
  const request = new Request(setlineResource);
  const overrides = { audience: setlineResource, permissions: ["setline.read"] };
  await assert.doesNotReject(
    verifyAuth0AccessToken(await fixture.token(overrides), request, setlineRoute, env, fixture.getKey),
  );
  await assert.rejects(
    verifyAuth0AccessToken(
      await fixture.token({ ...overrides, subject: "google-oauth2|other123456" }),
      request,
      setlineRoute,
      env,
      fixture.getKey,
    ),
  );
});

test("Fleet owner grant requires the exact owner, resource and delegated read consent", async () => {
  const fixture = await signingFixture();
  const request = new Request(FLEET_OWNER_MCP_RESOURCE);
  const route = requestHostedRoute(new URL(request.url), true)!;
  const now = Math.floor(Date.now() / 1000);
  const valid: TokenOverrides = {
    audience: FLEET_OWNER_MCP_RESOURCE,
    scope: FLEET_OWNER_MCP_SCOPE,
    permissions: [FLEET_OWNER_MCP_SCOPE],
  };
  for (const audience of [
    FLEET_OWNER_MCP_RESOURCE,
    [FLEET_OWNER_MCP_RESOURCE, `${issuer}userinfo`],
  ]) {
    const grant = await verifyAuth0AccessToken(await fixture.token({ ...valid, audience, scope: `${FLEET_OWNER_MCP_SCOPE} openid profile email offline_access` }), request, route, env, fixture.getKey);
    assert.deepEqual(grant, {
      subject: ownerId, product: "fleet-owner", resource: FLEET_OWNER_MCP_RESOURCE, scope: FLEET_OWNER_MCP_SCOPE,
    });
  }
  for (const overrides of [
    { subject: "google-oauth2|other-owner" },
    { subject: "auth0|other" },
    { audience: resource },
    { audience: [FLEET_OWNER_MCP_RESOURCE, resource] },
    { issuer: "https://wrong.us.auth0.com/" },
    { scope: undefined }, // A permissions claim is not delegated user consent.
    { scope: "calorie.read" },
    { scope: "fleet-owner.write" },
    { scope: "fleet-owner.read fleet-owner.write" },
    { scope: "fleet-owner.read calorie.read" },
    { issuedAt: now + 180 },
    { issuedAt: now - 300, expiresAt: now - 120 },
    { expiresAt: now + 7_200 },
  ] satisfies TokenOverrides[]) {
    await assert.rejects(verifyAuth0AccessToken(
      await fixture.token({ ...valid, ...overrides }), request, route, env, fixture.getKey,
    ));
  }
  const validToken = await fixture.token(valid);
  await assert.rejects(verifyAuth0AccessToken(validToken, new Request(`${FLEET_OWNER_MCP_RESOURCE}?alternate=1`), route, env, fixture.getKey));
  const forged = await signingFixture();
  await assert.rejects(verifyAuth0AccessToken(await forged.token(valid), request, route, env, fixture.getKey));
});

test("Anchor grants preserve verified read/write permissions without widening read-only tokens", async () => {
  const fixture = await signingFixture();
  const anchor = hostedRoute("/anchor/mcp")!;
  const audience = "https://mcp.significanthobbies.com/anchor/mcp";
  const request = new Request(audience);
  for (const permissions of [["anchor.read"], ["anchor.read", "anchor.write", "calorie.read"]]) {
    const grant = await verifyAuth0AccessToken(
      await fixture.token({ audience, permissions, scope: permissions.join(" ") }), request, anchor, env, fixture.getKey,
    );
    assert.deepEqual(grant.scopes, permissions.filter((scope) => scope.startsWith("anchor.")));
  }
  await assert.rejects(verifyAuth0AccessToken(
    await fixture.token({ audience, permissions: ["anchor.write"], scope: "anchor.write" }), request, anchor, env, fixture.getKey,
  ));
});

test("authorization classification never accepts malformed or cross-product bearer tokens", async () => {
  const fixture = await signingFixture();
  const missing = await authorizeOAuthRequest(new Request(resource), route, env, fixture.getKey);
  const malformed = await authorizeOAuthRequest(
    new Request(resource, { headers: { Authorization: "Bearer not-a-jwt" } }),
    route,
    env,
    fixture.getKey,
  );
  const crossProduct = await authorizeOAuthRequest(
    new Request(resource, { headers: { Authorization: `Bearer ${await fixture.token({ permissions: ["anime-list.read"] })}` } }),
    route,
    env,
    fixture.getKey,
  );
  const authorizedToken = await fixture.token();
  const authorized = await authorizeOAuthRequest(
    new Request(resource, { headers: { Authorization: `Bearer ${authorizedToken}` } }),
    route,
    env,
    fixture.getKey,
  );
  assert.equal(missing.status, "missing");
  assert.equal(malformed.status, "invalid");
  assert.equal(crossProduct.status, "invalid");
  assert.equal(authorized.status, "authorized");
  if (authorized.status === "authorized") {
    assert.equal(authorized.accessToken, authorizedToken);
    assert.equal(authorized.grant.subject, ownerId);
  }
});

function authorizationServerMetadata(): Record<string, unknown> {
  return {
    issuer,
    authorization_endpoint: `${issuer}authorize`,
    token_endpoint: `${issuer}oauth/token`,
    registration_endpoint: `${issuer}oidc/register`,
    jwks_uri: `${issuer}.well-known/jwks.json`,
    client_id_metadata_document_supported: true,
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    scopes_supported: ["openid", "profile", "email", "offline_access", ...PRIVATE_HOSTED_SCOPES],
  };
}

test("protected resource metadata exposes one exact private route and Auth0 issuer", async () => {
  const response = await handleOAuthMetadataRequest(
    new Request("https://mcp.example/.well-known/oauth-protected-resource/calorie/mcp"),
    env,
  );
  assert.ok(response);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: [scope],
    resource_name: "calorie read-only MCP",
  });

  const publicRoute = await handleOAuthMetadataRequest(
    new Request("https://mcp.example/.well-known/oauth-protected-resource/starboard/mcp"),
    env,
  );
  assert.ok(publicRoute);
  assert.equal(publicRoute.status, 404);
});

test("retired Reader has no protected resource metadata on its former hostname", async () => {
  const response = await handleOAuthMetadataRequest(
    new Request("https://reader-mcp.significanthobbies.com/.well-known/oauth-protected-resource/reader/mcp"),
    env,
  );
  assert.equal(response?.status, 404);
});

test("Fleet owner MCP stays private until explicitly enabled with a bound service", async () => {
  const fixture = await signingFixture();
  const fleetIssuer = "https://fleet-owner-binding-test.us.auth0.com/";
  const valid: TokenOverrides = {
    issuer: fleetIssuer,
    audience: FLEET_OWNER_MCP_RESOURCE,
    scope: FLEET_OWNER_MCP_SCOPE,
    permissions: [FLEET_OWNER_MCP_SCOPE],
  };
  const token = await fixture.token(valid);
  const toolNames = [
    "list_project_readiness", "get_project_readiness", "list_project_collections", "list_domain_outcomes",
  ];
  let bindingCalls = 0;
  let jwksCalls = 0;
  const binding = {
    async handle(request: Request): Promise<Response> {
      bindingCalls++;
      assert.equal(request.url, FLEET_OWNER_MCP_RESOURCE);
      assert.equal(request.method, "POST");
      assert.equal(request.redirect, "manual");
      assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
      assert.equal(request.headers.get("cf-access-jwt-assertion"), null);
      assert.equal(request.headers.get("x-owner"), null);
      assert.equal(request.headers.get("mcp-protocol-version"), "2025-11-25");
      const message = await request.json() as { id?: number; method: string; params?: { name?: string; arguments?: { project_id?: string } } };
      if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (message.method === "tools/list") return Response.json({
        jsonrpc: "2.0", id: message.id,
        result: {
          tools: [...toolNames, "delete_readiness"].map((name) => ({
            name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true },
          })),
        },
      }, { headers: { "Set-Cookie": "private-fixture=1", "X-Private": "internal-metadata" } });
      if (message.method === "tools/call") {
        if (message.params?.arguments?.project_id === "unavailable") {
          return Response.json({ error: "private-upstream-detail" }, { status: 503 });
        }
        if (message.params?.arguments?.project_id === "oversized") {
          return new Response("x".repeat(1_000_001), { headers: { "Content-Type": "application/json" } });
        }
        return Response.json({
          jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "owner-only-summary" }] },
        });
      }
      return Response.json({ jsonrpc: "2.0", id: message.id, result: {} });
    },
  };
  const base = { ...env, AUTH0_ISSUER: fleetIssuer };
  const active = { ...base, MCP_ENABLED_FLEET_OWNER_READ: "1", FLEET_OWNER_MCP: binding } as HostedWorkerEnv;
  const metadata = "https://mcp.sassmaker.com/.well-known/oauth-protected-resource/fleet-owner/mcp";
  const packet = (method: string, params: unknown = {}, id?: number) => ({
    jsonrpc: "2.0", method, params, ...(id === undefined ? {} : { id }),
  });
  const request = (
    accessToken: string | undefined,
    body: unknown,
    url = FLEET_OWNER_MCP_RESOURCE,
  ) => new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-protocol-version": "2025-11-25",
      "cf-access-jwt-assertion": "spoofed",
      "x-owner": "spoofed",
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const href = input instanceof Request ? input.url : String(input);
    assert.equal(href, `${fleetIssuer}.well-known/jwks.json`, "Unexpected public upstream fetch");
    jwksCalls++;
    return Response.json({ keys: [fixture.publicJwk] });
  }) as typeof fetch;
  try {
    for (const disabled of [
      base,
      { ...base, FLEET_OWNER_MCP: binding },
      { ...base, MCP_ENABLED_FLEET_OWNER_READ: "1" },
      { ...base, MCP_ENABLED_FLEET_OWNER_READ: "true", FLEET_OWNER_MCP: binding },
    ]) {
      assert.equal((await worker.fetch(request(token, packet("tools/list", {}, 1)), disabled as HostedWorkerEnv)).status, 404);
      assert.equal((await worker.fetch(new Request(metadata), disabled as HostedWorkerEnv)).status, 404);
    }
    for (const url of [
      FLEET_OWNER_MCP_RESOURCE.replace("mcp.sassmaker.com", "mcp.example"),
      FLEET_OWNER_MCP_RESOURCE.replace("mcp.sassmaker.com", "mcp.sassmaker.com:8443"),
      FLEET_OWNER_MCP_RESOURCE + "?access=write",
    ]) {
      assert.equal((await worker.fetch(request(token, packet("tools/list", {}, 1), url), active)).status, 404);
    }
    assert.equal(jwksCalls, 0);
    assert.equal(bindingCalls, 0);

    const challenge = await worker.fetch(request(undefined, packet("tools/list", {}, 1)), active);
    assert.equal(challenge.status, 401);
    assert.match(challenge.headers.get("www-authenticate") ?? "", /fleet-owner\.read/u);
    assert.ok((challenge.headers.get("www-authenticate") ?? "").includes(metadata));
    const metadataResponse = await worker.fetch(new Request(metadata), active);
    assert.equal(metadataResponse.status, 200);
    assert.deepEqual(await metadataResponse.json(), {
      resource: FLEET_OWNER_MCP_RESOURCE,
      authorization_servers: [fleetIssuer],
      bearer_methods_supported: ["header"],
      scopes_supported: [FLEET_OWNER_MCP_SCOPE],
      resource_name: "fleet-owner read-only MCP",
    });

    for (const overrides of [
      { subject: "google-oauth2|other-user" },
      { audience: resource },
      { scope: undefined },
      { scope: "fleet-owner.write" },
      { scope: "fleet-owner.read fleet-owner.write" },
      { scope: "fleet-owner.read calorie.read" },
    ] satisfies TokenOverrides[]) {
      const denied = await worker.fetch(request(await fixture.token({ ...valid, ...overrides }), packet("tools/list", {}, 1)), active);
      assert.equal(denied.status, 401);
      assert.doesNotMatch(await denied.text(), /owner-only-summary|delete_readiness/u);
    }
    assert.equal(bindingCalls, 0);
    const listed = await worker.fetch(request(token, packet("tools/list", {}, 1)), active);
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get("cache-control"), "no-store");
    assert.match(listed.headers.get("server-timing") ?? "", /upstream;dur=/u);
    assert.equal(listed.headers.get("set-cookie"), null);
    assert.equal(listed.headers.get("x-private"), null);
    const result = await listed.json() as { result: { tools: Array<{ name: string; securitySchemes: unknown }> } };
    assert.deepEqual(result.result.tools.map(({ name }) => name), toolNames);
    for (const tool of result.result.tools) assert.deepEqual(tool.securitySchemes, [{ type: "oauth2", scopes: [FLEET_OWNER_MCP_SCOPE] }]);
    assert.equal(bindingCalls, 1);
    const denied = await worker.fetch(request(token, packet("tools/call", { name: "delete_readiness" }, 2)), active);
    assert.equal(denied.status, 200);
    assert.match(await denied.text(), /Tool is not available/u);
    const methodDenied = await worker.fetch(request(token, packet("resources/list", {}, 3)), active);
    assert.match(await methodDenied.text(), /Method is not available/u);
    assert.equal(bindingCalls, 1);
    const called = await worker.fetch(request(token, packet("tools/call", { name: "get_project_readiness", arguments: { project_id: "example" } }, 4)), active);
    assert.match(await called.text(), /owner-only-summary/u);
    assert.equal(bindingCalls, 2);
    const notified = await worker.fetch(request(token, packet("notifications/initialized")), active);
    assert.equal(notified.status, 202);
    assert.equal(await notified.text(), "");
    assert.equal(bindingCalls, 3);
    const unavailable = await worker.fetch(request(token, packet("tools/call", {
      name: "get_project_readiness", arguments: { project_id: "unavailable" },
    }, 5)), active);
    assert.equal(unavailable.status, 503);
    assert.doesNotMatch(await unavailable.text(), /private-upstream-detail/u);
    const oversized = await worker.fetch(request(token, packet("tools/call", {
      name: "get_project_readiness", arguments: { project_id: "oversized" },
    }, 6)), active);
    assert.equal(oversized.status, 502);
    assert.match(await oversized.text(), /exceeded the size limit/u);
    assert.equal(bindingCalls, 5);
    assert.equal(jwksCalls, 1);
    const publicLanding = await worker.fetch(new Request("https://mcp.sassmaker.com/"), active);
    assert.equal(publicLanding.status, 404);
    assert.doesNotMatch(await publicLanding.text(), /fleet-owner\/mcp|owner-only-summary/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Fleet owner custom domain exposes only the gated canonical MCP and exact OAuth metadata", async () => {
  const origin = "https://mcp.sassmaker.com";
  const publicRoute = "/saas-maker/mcp";
  const authorizationMetadata = "/.well-known/oauth-authorization-server";
  const protectedMetadata = "/.well-known/oauth-protected-resource/fleet-owner/mcp";
  let bindingCalls = 0;
  let metadataCalls = 0;
  const binding = { async handle() { bindingCalls++; return Response.json({}); } };
  const base = {
    ...env, MCP_ENABLED_WRITE_PRODUCTS: "", SETLINE_MCP_TOKEN: "",
    OPENAI_CHALLENGE_SAAS_MAKER: "synthetic-prepared-challenge",
  };
  const active = {
    ...base, MCP_ENABLED_FLEET_OWNER_READ: "1", FLEET_OWNER_MCP: binding,
  } as HostedWorkerEnv;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    assert.equal(input instanceof Request ? input.url : String(input), `${issuer}.well-known/oauth-authorization-server`);
    metadataCalls++;
    return Response.json(authorizationServerMetadata());
  }) as typeof fetch;
  try {
    const deniedPaths = [
      "/", "/health", "/robots.txt", "/sitemap.xml", "/og-image.png",
      "/.well-known/openai-apps-challenge", publicRoute, "/calorie/mcp", "/anchor/mcp", "/techdata/mcp",
      "/.well-known/oauth-protected-resource/calorie/mcp",
      "/.well-known/oauth-protected-resource/saas-maker/mcp",
      "/fleet-owner/mcp/", "/fleet-owner/mcp?access=write",
      `${protectedMetadata}?scope=calorie.read`, `${authorizationMetadata}?test=1`,
    ];
    for (const config of [base, active]) {
      for (const path of deniedPaths) {
        for (const method of ["GET", "POST", "OPTIONS"]) {
          const result = await worker.fetch(new Request(`${origin}${path}`, { method }), config as HostedWorkerEnv);
          assert.equal(result.status, 404, `${method} ${path}`);
          assert.equal(result.headers.get("cache-control"), "no-store");
          assert.doesNotMatch(await result.text(), /synthetic-prepared-challenge/u);
        }
      }
    }
    assert.equal(requestHostedRoute(new URL(`${origin}${publicRoute}`), true), undefined);
    assert.equal(requestHostedRoute(new URL(`https://mcp.example${publicRoute}`), true)?.id, "saas-maker");
    assert.equal((await handleHostedRequest(new Request(`${origin}${publicRoute}`))).status, 404);
    assert.equal((await handleOAuthMetadataRequest(new Request(`${origin}${authorizationMetadata}`), base))?.status, 404);
    assert.equal((await worker.fetch(new Request(`${origin}${authorizationMetadata}`), base as HostedWorkerEnv)).status, 404);
    assert.equal(metadataCalls, 0);
    const metadataResponse = await worker.fetch(new Request(`${origin}${authorizationMetadata}`), active);
    assert.equal(metadataResponse.status, 200);
    assert.equal((await metadataResponse.json() as { issuer: string }).issuer, issuer);
    assert.equal(metadataCalls, 1);
    assert.equal(bindingCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Fleet owner body reads cancel on deadline or incoming abort before any private RPC can start", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const disconnect of [false, true]) {
    const incoming = new AbortController();
    let reading!: () => void;
    const readStarted = new Promise<void>((resolve) => { reading = resolve; });
    let cancelled = false;
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { bodyController = controller; },
      pull() { reading(); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const request = new Request(FLEET_OWNER_MCP_RESOURCE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: incoming.signal,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    let bindingCalls = 0;
    const pending = handleHostedRequest(request, async () => {
      assert.fail("The private binding route must not use public fetch");
    }, {
      grant: {
        subject: ownerId, product: "fleet-owner", resource: FLEET_OWNER_MCP_RESOURCE, scope: FLEET_OWNER_MCP_SCOPE,
      },
      upstreamToken: "header.payload.signature",
    }, undefined, {
      writeProducts: [],
      fleetOwnerMcp: {
        async handle() {
          bindingCalls++;
          return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
        },
      },
    });

    await Promise.race([readStarted, pending.then(() => assert.fail("Request ended before reading the body"))]);
    if (disconnect) incoming.abort(new Error("synthetic client disconnect"));
    else t.mock.timers.tick(10_000);
    const response = await pending;
    assert.equal(response.status, 500);
    assert.equal(cancelled, true);
    assert.equal(bindingCalls, 0);
    assert.throws(() => bodyController.enqueue(new TextEncoder().encode(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/list", params: {},
    }))));
    await Promise.resolve();
    assert.equal(bindingCalls, 0);
  }
});

test("Fleet owner failures after private dispatch consistently return retryable unavailability", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const mode of ["binding-stall", "body-stall", "body-error"]) {
    let atBoundary!: () => void;
    const boundary = new Promise<void>((resolve) => { atBoundary = resolve; });
    let cancelled = false;
    let bindingCalls = 0;
    let upstreamSignal: AbortSignal | undefined;
    const request = new Request(FLEET_OWNER_MCP_RESOURCE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const pending = handleHostedRequest(request, async () => {
      assert.fail("Unexpected public fetch");
    }, {
      grant: {
        subject: ownerId, product: "fleet-owner", resource: FLEET_OWNER_MCP_RESOURCE, scope: FLEET_OWNER_MCP_SCOPE,
      },
      upstreamToken: "header.payload.signature",
    }, undefined, {
      writeProducts: [],
      fleetOwnerMcp: {
        async handle(upstreamRequest) {
          bindingCalls++;
          upstreamSignal = upstreamRequest.signal;
          if (mode === "binding-stall") {
            atBoundary();
            return new Promise<Response>(() => undefined);
          }
          return new Response(new ReadableStream<Uint8Array>({
            pull(controller) {
              if (mode === "body-error") controller.error(new Error("private-stream-error"));
              else atBoundary();
            },
            cancel() { cancelled = true; },
          }, { highWaterMark: 0 }), { headers: { "Content-Type": "application/json" } });
        },
      },
    });
    if (mode !== "body-error") {
      await Promise.race([boundary, pending.then(() => assert.fail("Request ended before private dispatch was pending"))]);
      t.mock.timers.tick(10_000);
    }
    const response = await pending;
    assert.equal(response.status, 503, mode);
    assert.equal(response.headers.get("Retry-After"), "300", mode);
    assert.doesNotMatch(await response.text(), /private-stream-error/u);
    assert.equal(bindingCalls, 1, mode);
    if (mode !== "body-error") assert.equal(upstreamSignal?.aborted, true, mode);
    if (mode === "body-stall") assert.equal(cancelled, true);
  }
});

test("declared oversized Fleet owner bodies cancel both streams without delaying the error", async () => {
  let cancelledRequest = false;
  let cancelledResponse = false;
  let bindingCalls = 0;
  const tooLarge = new Request(FLEET_OWNER_MCP_RESOURCE, {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "256001" },
    body: new ReadableStream<Uint8Array>({
      cancel() { cancelledRequest = true; throw new Error("synthetic cancel failure"); },
    }, { highWaterMark: 0 }),
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  const authorization = {
    grant: {
      subject: ownerId, product: "fleet-owner", resource: FLEET_OWNER_MCP_RESOURCE, scope: FLEET_OWNER_MCP_SCOPE,
    },
    upstreamToken: "header.payload.signature",
  };
  const activation = {
    writeProducts: [],
    fleetOwnerMcp: {
      async handle() {
        bindingCalls++;
        return new Response(new ReadableStream<Uint8Array>({
          cancel() { cancelledResponse = true; throw new Error("synthetic cancel failure"); },
        }, { highWaterMark: 0 }), {
          headers: { "Content-Type": "application/json", "Content-Length": "1000001" },
        });
      },
    },
  };
  const noPublicFetch: typeof fetch = async () => { assert.fail("Unexpected public fetch"); };
  const rejectedRequest = await handleHostedRequest(tooLarge, noPublicFetch, authorization, undefined, activation);
  assert.equal(rejectedRequest.status, 413);
  assert.equal(cancelledRequest, true);
  assert.equal(bindingCalls, 0);
  const request = new Request(FLEET_OWNER_MCP_RESOURCE, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const rejectedResponse = await handleHostedRequest(request, noPublicFetch, authorization, undefined, activation);
  assert.equal(rejectedResponse.status, 502);
  assert.equal(cancelledResponse, true);
  assert.equal(bindingCalls, 1);
});

test("streamed overflow and private-service failure preserve their status if cancellation rejects or stalls", { timeout: 2_000 }, async () => {
  for (const stalls of [false, true]) {
    let cancelledRequests = 0;
    let cancelledResponses = 0;
    let cancelledFailures = 0;
    let bindingCalls = 0;
    const cancel = (mark: () => void): Promise<void> => {
      mark();
      return stalls ? new Promise<void>(() => undefined) : Promise.reject(new Error("synthetic cancel failure"));
    };
    const stream = (size: number, mark: () => void) => new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(size)); },
      cancel() { return cancel(mark); },
    }, { highWaterMark: 0 });
    const authorization = {
      grant: {
        subject: ownerId, product: "fleet-owner", resource: FLEET_OWNER_MCP_RESOURCE, scope: FLEET_OWNER_MCP_SCOPE,
      },
      upstreamToken: "header.payload.signature",
    };
    const noPublicFetch: typeof fetch = async () => { assert.fail("Unexpected public fetch"); };
    const request = () => new Request(FLEET_OWNER_MCP_RESOURCE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const activation = {
      writeProducts: [],
      fleetOwnerMcp: {
        async handle() {
          bindingCalls++;
          return bindingCalls === 1
            ? new Response(stream(1_000_001, () => cancelledResponses++), {
                headers: { "Content-Type": "application/json" },
              })
            : new Response(stream(10, () => cancelledFailures++), { status: 503 });
        },
      },
    };
    const oversized = new Request(FLEET_OWNER_MCP_RESOURCE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream(256_001, () => cancelledRequests++),
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const rejectedRequest = await handleHostedRequest(oversized, noPublicFetch, authorization, undefined, activation);
    assert.equal(rejectedRequest.status, 413);
    assert.equal(cancelledRequests, 1);
    assert.equal(bindingCalls, 0);
    const rejectedResponse = await handleHostedRequest(request(), noPublicFetch, authorization, undefined, activation);
    assert.equal(rejectedResponse.status, 502);
    assert.equal(cancelledResponses, 1);
    const unavailable = await handleHostedRequest(request(), noPublicFetch, authorization, undefined, activation);
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers.get("Retry-After"), "300");
    assert.equal(cancelledFailures, 1);
    assert.equal(bindingCalls, 2);
  }
});

test("Fleet owner response transformations obey the final byte cap and binding rejection retains retry guidance", async () => {
  const authorization = {
    grant: {
      subject: ownerId, product: "fleet-owner", resource: FLEET_OWNER_MCP_RESOURCE, scope: FLEET_OWNER_MCP_SCOPE,
    },
    upstreamToken: "header.payload.signature",
  };
  const request = () => new Request(FLEET_OWNER_MCP_RESOURCE, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const payload = {
    jsonrpc: "2.0", id: 1, result: {
      tools: [{ name: "list_project_readiness", description: "", inputSchema: { type: "object" } }],
    },
  };
  payload.result.tools[0]!.description = "x".repeat(999_999 - new TextEncoder().encode(JSON.stringify(payload)).byteLength);
  const body = JSON.stringify(payload);
  assert.equal(new TextEncoder().encode(body).byteLength, 999_999);
  let bindingCalls = 0;
  const activation = {
    writeProducts: [],
    fleetOwnerMcp: {
      async handle() {
        bindingCalls++;
        if (bindingCalls === 2) throw new Error("private-binding-detail");
        return new Response(body, { headers: { "Content-Type": "application/json" } });
      },
    },
  };
  const noPublicFetch: typeof fetch = async () => { assert.fail("Unexpected public fetch"); };
  const expanded = await handleHostedRequest(request(), noPublicFetch, authorization, undefined, activation);
  assert.equal(expanded.status, 502);
  assert.match(await expanded.text(), /exceeded the size limit/u);
  const rejectedBinding = await handleHostedRequest(request(), noPublicFetch, authorization, undefined, activation);
  assert.equal(rejectedBinding.status, 503);
  assert.equal(rejectedBinding.headers.get("Retry-After"), "300");
  assert.doesNotMatch(await rejectedBinding.text(), /private-binding-detail/u);
  assert.equal(bindingCalls, 2);
});

test("Fleet owner accepts only matching JSON-RPC responses and empty initialization acknowledgements", async () => {
  const authorization = {
    grant: {
      subject: ownerId, product: "fleet-owner", resource: FLEET_OWNER_MCP_RESOURCE, scope: FLEET_OWNER_MCP_SCOPE,
    },
    upstreamToken: "header.payload.signature",
  };
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
  const valid = { jsonrpc: "2.0", id: 1, result: { tools: [] } };
  const privateDetail = "private-upstream-detail";
  const noPublicFetch: typeof fetch = async () => { assert.fail("Unexpected public fetch"); };
  let bindingCalls = 0;
  const invoke = (
    message: unknown, response: Response, headers: HeadersInit = { "content-type": "application/json" },
  ) => handleHostedRequest(
    new Request(FLEET_OWNER_MCP_RESOURCE, {
      method: "POST",
      headers,
      body: message instanceof Uint8Array ? Uint8Array.from(message).buffer
        : typeof message === "string" ? message : JSON.stringify(message),
    }),
    noPublicFetch, authorization, undefined, {
      writeProducts: [],
      fleetOwnerMcp: {
        async handle() {
          bindingCalls++;
          return response;
        },
      },
    },
  );
  for (const request of [null, [], { method: "tools/list", id: 1 }, { ...list, id: null },
    { ...list, id: undefined }, { ...list, id: 1.1 }, { ...notification, id: 1 },
    '{"jsonrpc":"2.0","id":9007199254740993,"method":"tools/list"}',
    '{"jsonrpc":"2.0","id":1.0000000000000001,"method":"tools/list"}',
    '{"jsonrpc":"2.0","id":1e-400,"method":"tools/list"}',
    '{"jsonrpc":"2.0","id":-0,"method":"tools/list"}']) {
    assert.equal((await invoke(request, Response.json(valid))).status, 400);
  }
  const malformedUtf8 = (json: string) => {
    const bytes = new TextEncoder().encode(json);
    const marker = bytes.indexOf(0x7e);
    assert.notEqual(marker, -1);
    bytes[marker] = 0xff;
    return bytes;
  };
  assert.equal((await invoke(malformedUtf8('{"jsonrpc":"2.0","id":"~","method":"tools/list"}'),
    Response.json({ ...valid, id: "\uFFFD" }))).status, 400);
  const conflictingContentType = new Headers({ "Content-Type": "application/json; charset=utf-8" });
  conflictingContentType.append("Content-Type", "text/html");
  for (const headers of [conflictingContentType, { "Content-Type": "application/json; charset" }]) {
    assert.equal((await invoke(list, Response.json(valid), headers)).status, 415);
  }
  assert.equal(bindingCalls, 0);
  for (const [message, response] of [
    [list, Response.json({ error: privateDetail })],
    [list, Response.json(null)],
    [list, Response.json({ ...valid, jsonrpc: "1.0" })],
    [list, Response.json({ ...valid, id: 2 })],
    [list, Response.json({ ...valid, id: "1" })],
    [list, new Response('{"jsonrpc":"2.0","id":1.0000000000000001,"result":{"tools":[]}}', { headers: { "Content-Type": "application/json" } })],
    [{ ...list, id: 0 }, new Response('{"jsonrpc":"2.0","id":1e-400,"result":{"tools":[]}}', { headers: { "Content-Type": "application/json" } })],
    [{ ...list, id: "\uFFFD" }, new Response(malformedUtf8('{"jsonrpc":"2.0","id":"~","result":{"tools":[]}}'), {
      headers: { "Content-Type": "application/json" },
    })],
    [list, Response.json({ ...valid, result: { tools: { exposed: privateDetail } } })],
    [list, Response.json({ ...valid, result: [] })],
    [list, Response.json({ ...valid, result: { tools: [{ name: ["list_project_readiness"], inputSchema: { type: "object" } }] } })],
    [list, Response.json({ ...valid, result: { tools: [{ name: "list_project_readiness", inputSchema: { type: "string" } }] } })],
    [list, Response.json({ ...valid, error: { code: -32603, message: privateDetail } })],
    [list, Response.json({ jsonrpc: "2.0", id: 1, error: { code: "bad", message: privateDetail } })],
    [list, new Response('{"jsonrpc":"2.0","id":1,"error":{"code":-32601.0000000000001,"message":"private-upstream-detail"}}', {
      headers: { "Content-Type": "application/json" },
    })],
    [list, new Response('{"jsonrpc":"2.0","id":1,"error":{"code":1e-400,"message":"private-upstream-detail"}}', {
      headers: { "Content-Type": "application/json" },
    })],
    [list, new Response(privateDetail, { headers: { "Content-Type": "application/json" } })],
    [list, new Response(JSON.stringify(valid), { headers: { "Content-Type": "text/html; profile=application/json" } })],
    [list, new Response(JSON.stringify(valid), { headers: conflictingContentType })],
    [list, new Response(JSON.stringify(valid), { headers: { "Content-Type": "application/json; charset" } })],
    [{ ...list, method: "initialize" }, Response.json({ ...valid, result: { diagnostic: privateDetail } })],
    [{ ...list, method: "tools/call", params: { name: "list_project_readiness" } },
      Response.json({ ...valid, result: { diagnostic: privateDetail } })],
    [{ ...list, method: "ping" }, Response.json({ ...valid, result: { diagnostic: privateDetail } })],
    [list, Response.json(valid, { status: 202 })],
    [notification, Response.json(valid)],
    [notification, new Response(privateDetail, { status: 202 })],
  ] as const) {
    const result = await invoke(message, response);
    assert.equal(result.status, 502);
    assert.doesNotMatch(await result.text(), /private-upstream-detail/u);
  }
  const errorResponse = await invoke(list, Response.json({
    jsonrpc: "2.0", id: 1, error: { code: -32602, message: privateDetail, data: privateDetail },
  }));
  assert.equal(errorResponse.status, 200);
  assert.deepEqual(await errorResponse.json(), {
    jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Fleet owner MCP request failed." },
  });
  const successful = await invoke(list, Response.json({ ...valid, private: privateDetail }));
  assert.equal(successful.status, 200);
  assert.deepEqual(await successful.json(), valid);
  const stringId = "9007199254740993";
  const charset = await invoke({ ...list, id: stringId }, new Response(JSON.stringify({ ...valid, id: stringId }), {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  }), { "Content-Type": 'application/json; charset="UTF-8"' });
  assert.equal(charset.status, 200);
  assert.equal(charset.headers.get("content-type"), "application/json");
  assert.deepEqual(await charset.json(), { ...valid, id: stringId });
  const replacementId = await invoke({ ...list, id: "\uFFFD" }, Response.json({ ...valid, id: "\uFFFD" }));
  assert.equal(replacementId.status, 200);
  const nestedId = await invoke('{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"id":1e-400}}',
    Response.json(valid));
  assert.equal(nestedId.status, 200);
  const initialized = await invoke({ ...list, method: "initialize" }, Response.json({
    ...valid, result: {
      protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "binding", version: "1" },
    },
  }));
  assert.equal(initialized.status, 200);
  assert.equal((await initialized.json() as { result: { serverInfo: { name: string } } }).result.serverInfo.name, "app-health-fleet-owner");
  const accepted = await invoke(notification, new Response(null, { status: 202 }));
  assert.equal(accepted.status, 202);
  assert.equal(await accepted.text(), "");
});

test("authorization-server proxy fails closed unless Auth0 advertises MCP compatibility", async () => {
  let requested = "";
  let requestedRedirect: RequestRedirect | undefined;
  const response = await handleOAuthMetadataRequest(
    new Request("https://mcp.example/.well-known/oauth-authorization-server"),
    env,
    async (input, init) => {
      requested = String(input);
      requestedRedirect = init?.redirect;
      return Response.json(authorizationServerMetadata());
    },
  );
  assert.ok(response);
  assert.equal(response.status, 200);
  assert.equal(requested, `${issuer}.well-known/oauth-authorization-server`);
  assert.equal(requestedRedirect, "manual");
  assert.deepEqual(await response.json(), authorizationServerMetadata());

  const invalidMetadata = authorizationServerMetadata();
  delete invalidMetadata.client_id_metadata_document_supported;
  const rejected = await handleOAuthMetadataRequest(
    new Request("https://mcp.example/.well-known/oauth-authorization-server"),
    env,
    async () => Response.json(invalidMetadata),
  );
  assert.ok(rejected);
  assert.equal(rejected.status, 503);
  assert.equal(rejected.headers.get("retry-after"), "30");
});

test("CIMD metadata works without dynamic registration while advertised endpoints stay issuer-bound", async () => {
  const metadata = authorizationServerMetadata();
  delete metadata.registration_endpoint;
  const response = await handleOAuthMetadataRequest(
    new Request("https://mcp.example/.well-known/oauth-authorization-server"),
    env,
    async () => Response.json(metadata),
  );
  assert.equal(response?.status, 200);
  assert.deepEqual(await response?.json(), metadata);

  metadata.registration_endpoint = "https://other.example/register";
  const rejected = await handleOAuthMetadataRequest(
    new Request("https://mcp.example/.well-known/oauth-authorization-server"),
    env,
    async () => Response.json(metadata),
  );
  assert.equal(rejected?.status, 503);
});

test("Worker entrypoint invokes the runtime fetch with its global receiver", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = (function (this: unknown) {
    assert.equal(this, globalThis);
    called = true;
    return Promise.resolve(Response.json(authorizationServerMetadata()));
  }) as typeof fetch;

  try {
    const response = await worker.fetch(
      new Request("https://mcp.example/.well-known/oauth-authorization-server"),
      env as Env,
    );
    assert.equal(response.status, 200);
    assert.equal(called, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("public endpoint directory disables automatic newsletter capture", async () => {
  const response = await worker.fetch(
    new Request("https://calorie-mcp.significanthobbies.com/"),
    env as Env,
  );
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<footer data-fleet-footer="studio" data-catalog-id="chatgpt-connections"/u);
  assert.doesNotMatch(html, /data-subscribe/u);
  const policy = response.headers.get("Content-Security-Policy") ?? "";
  assert.match(policy, /connect-src [^;]*https:\/\/api\.sassmaker\.com/u);
  assert.match(policy, /img-src [^;]*blob:/u);
  assert.doesNotMatch(html, /health\.sassmaker\.com\/tracker\.js/u);
  assert.doesNotMatch(policy, /ingest\.sassmaker\.com/u);
});

test("only the configured anonymous directory loads browser analytics", async () => {
  const trackerEnv = {
    ...env,
    APP_HEALTH_BROWSER_KEY: "pk_test_public_browser_key",
  } as HostedWorkerEnv;
  const root = await worker.fetch(
    new Request("https://calorie-mcp.significanthobbies.com/"),
    trackerEnv,
  );
  const html = await root.text();
  assert.equal((html.match(/health\.sassmaker\.com\/tracker\.js/gu) ?? []).length, 1);
  assert.match(html, /src="https:\/\/health\.sassmaker\.com\/tracker\.js"/u);
  assert.match(html, /data-key="pk_test_public_browser_key"/u);
  assert.match(html, /data-project="app-69c3e3a1-270b-49c0-a31f-9fc1c71ef97f"/u);
  assert.match(html, /data-identity="session"/u);
  assert.match(html, /data-endpoint="https:\/\/ingest\.sassmaker\.com\/v1\/browser"/u);
  const policy = root.headers.get("Content-Security-Policy") ?? "";
  assert.match(policy, /script-src [^;]*https:\/\/health\.sassmaker\.com/u);
  assert.match(policy, /connect-src [^;]*https:\/\/ingest\.sassmaker\.com/u);

  const health = await worker.fetch(new Request("https://calorie-mcp.significanthobbies.com/health"), trackerEnv);
  assert.doesNotMatch(await health.text(), /tracker\.js/u);
  const incomplete = await worker.fetch(
    new Request("https://calorie-mcp.significanthobbies.com/"),
    { ...trackerEnv, APP_HEALTH_BROWSER_KEY: "" },
  );
  assert.doesNotMatch(await incomplete.text(), /tracker\.js/u);
  assert.doesNotMatch(incomplete.headers.get("Content-Security-Policy") ?? "", /ingest\.sassmaker\.com/u);
});

test("OpenAI verification challenges are isolated by branded plugin hostname", async () => {
  const challengeEnv = {
    ...env,
    OPENAI_CHALLENGE_CALORIE: "calorie-review-token",
    OPENAI_CHALLENGE_STARBOARD: "starboard-review-token",
  };
  const calorie = await worker.fetch(
    new Request("https://calorie-mcp.significanthobbies.com/.well-known/openai-apps-challenge"),
    challengeEnv as HostedWorkerEnv,
  );
  const starboard = await worker.fetch(
    new Request("https://starboard-mcp.codevetter.com/.well-known/openai-apps-challenge"),
    challengeEnv as HostedWorkerEnv,
  );
  const absent = await worker.fetch(
    new Request("https://anime-mcp.significanthobbies.com/.well-known/openai-apps-challenge"),
    challengeEnv as HostedWorkerEnv,
  );

  assert.equal(calorie.status, 200);
  assert.equal(await calorie.text(), "calorie-review-token");
  assert.equal(calorie.headers.get("cache-control"), "no-store");
  assert.equal(starboard.status, 200);
  assert.equal(await starboard.text(), "starboard-review-token");
  assert.equal(absent.status, 404);
});


test("runtime activation preserves Anchor's unauthenticated OAuth challenge", async () => {
  const request = () => new Request("https://mcp.example/anchor/mcp", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  const disabled = await worker.fetch(request(), env as HostedWorkerEnv);
  assert.equal(disabled.status, 401);
  assert.match(disabled.headers.get("www-authenticate") ?? "", /anchor.read anchor.write/u);
  assert.match(disabled.headers.get("www-authenticate") ?? "", /resource_metadata="https:\/\/mcp.example\/\.well-known\/oauth-protected-resource\/anchor\/mcp"/u);
  assert.equal(disabled.headers.get("cache-control"), "no-store");
  const enabled = await worker.fetch(request(), { ...env, MCP_ENABLED_WRITE_PRODUCTS: "anchor,anime-list,swe-interview-prep" } as HostedWorkerEnv);
  assert.equal(enabled.status, 401);
  assert.match(enabled.headers.get("www-authenticate") ?? "", /anchor.read anchor.write/u);
});

test("worker authorizes the active Anchor iCloud route using its independent delegated consent", async t => {
  const fixture = await signingFixture();
  const anchorIssuer = "https://anchor-icloud-activation-test.us.auth0.com/";
  const audience = "https://mcp.significanthobbies.com/anchor/mcp";
  const upstream = "https://anchor-icloud-mcp.sarthakagrawal927.workers.dev/mcp";
  const readScope = "anchor.read";
  const writeScope = "anchor.icloud.write";
  const full = await fixture.token({ issuer: anchorIssuer, audience, scope: `${readScope} ${writeScope}`, permissions: [readScope, writeScope] });
  const legacy = await fixture.token({ issuer: anchorIssuer, audience, scope: `${readScope} anchor.write`, permissions: [readScope, "anchor.write"] });
  const permissionOnly = await fixture.token({ issuer: anchorIssuer, audience, scope: readScope, permissions: [readScope, writeScope] });
  const noReadConsent = await fixture.token({ issuer: anchorIssuer, audience, scope: writeScope, permissions: [readScope, writeScope] });
  const active = { ...env, AUTH0_ISSUER: anchorIssuer, MCP_ENABLED_WRITE_PRODUCTS: "anchor,anchor-icloud-read,anchor-icloud" } as HostedWorkerEnv;
  const readOnly = { ...active, MCP_ENABLED_WRITE_PRODUCTS: "anchor,anchor-icloud-read" };
  const calls: Array<{ name: string; authorization: string | null }> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    if (href === `${anchorIssuer}.well-known/jwks.json`) return Response.json({ keys: [fixture.publicJwk] });
    assert.equal(href, upstream);
    const body = await new Response(init?.body).json() as { id: number; method: string; params: { name: string } };
    if (body.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: body.id, result: {
      tools: ["anchor_create_tag", "anchor_create_project", "anchor_update_goal", "anchor_list_devices", "anchor_queue_command", "anchor_get_command_status"].map(name => ({ name, inputSchema: { type: "object" } })),
    } });
    calls.push({ name: body.params.name, authorization: new Headers(init?.headers).get("authorization") });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "confirmed by fixture" }] } });
  });
  const request = (token: string, name = "anchor_create_tag") => new Request(audience, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { confirm: true } } }),
  });

  const result = await worker.fetch(request(full), active);
  assert.equal(result.status, 200);
  assert.match(await result.text(), /confirmed by fixture/u);
  assert.deepEqual(calls, [{ name: "anchor_create_tag", authorization: `Bearer ${full}` }]);
  for (const token of [legacy, permissionOnly]) {
    const denied = await worker.fetch(request(token), active);
    assert.equal(denied.status, 403);
    assert.match(denied.headers.get("www-authenticate") ?? "", /anchor\.read anchor\.icloud\.write/u);
  }
  for (const config of [active, readOnly]) {
    const deniedRead = await worker.fetch(request(noReadConsent, "anchor_get_capabilities"), config);
    assert.equal(deniedRead.status, 401);
  }
  const unavailableWrite = await worker.fetch(request(full), readOnly);
  assert.equal(unavailableWrite.status, 200);
  assert.equal((await unavailableWrite.json() as { result: { isError?: boolean } }).result.isError, true);
  assert.equal(calls.length, 1);
  const read = await worker.fetch(request(legacy, "anchor_get_capabilities"), readOnly);
  assert.equal(read.status, 200);
  assert.deepEqual(calls[1], { name: "anchor_get_capabilities", authorization: `Bearer ${legacy}` });

  const metadata = { ...active, MCP_ENABLED_WRITE_PRODUCTS: active.MCP_ENABLED_WRITE_PRODUCTS + ",anchor-icloud-metadata" };
  const commands = { ...active, MCP_ENABLED_WRITE_PRODUCTS: active.MCP_ENABLED_WRITE_PRODUCTS + ",anchor-icloud-commands" };
  const toolUnavailable = async (name: string, config: HostedWorkerEnv) => {
    const count = calls.length;
    const denied = await worker.fetch(request(full, name), config);
    assert.equal(denied.status, 200);
    assert.equal((await denied.json() as { result: { isError?: boolean } }).result.isError, true);
    assert.equal(calls.length, count);
  };
  await toolUnavailable("anchor_create_project", active);
  await toolUnavailable("anchor_queue_command", metadata);
  await toolUnavailable("anchor_create_project", commands);
  await toolUnavailable("anchor_create_project", { ...readOnly, MCP_ENABLED_WRITE_PRODUCTS: readOnly.MCP_ENABLED_WRITE_PRODUCTS + ",anchor-icloud-metadata" });
  const deniedMetadata = await worker.fetch(request(legacy, "anchor_create_project"), metadata);
  assert.equal(deniedMetadata.status, 403);
  const allowedMetadata = await worker.fetch(request(full, "anchor_create_project"), metadata);
  assert.equal(allowedMetadata.status, 200);
  assert.deepEqual(calls.at(-1), { name: "anchor_create_project", authorization: `Bearer ${full}` });
  const deniedCommand = await worker.fetch(request(legacy, "anchor_queue_command"), commands);
  assert.equal(deniedCommand.status, 403);
  const allowedCommand = await worker.fetch(request(full, "anchor_queue_command"), commands);
  assert.equal(allowedCommand.status, 200);
  assert.deepEqual(calls.at(-1), { name: "anchor_queue_command", authorization: `Bearer ${full}` });
  const commandRead = await worker.fetch(request(legacy, "anchor_list_devices"), commands);
  assert.equal(commandRead.status, 200);
  assert.deepEqual(calls.at(-1), { name: "anchor_list_devices", authorization: `Bearer ${legacy}` });

  const list = await worker.fetch(new Request(audience, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${full}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }), metadata);
  const tools = (await list.json() as { result: { tools: Array<{ name: string; securitySchemes: unknown }> } }).result.tools;
  assert.deepEqual(tools.map(tool => tool.name), ["anchor_create_tag", "anchor_create_project", "anchor_update_goal"]);
  assert.deepEqual(tools[1]!.securitySchemes, [{ type: "oauth2", scopes: [readScope, writeScope] }]);
});

test("canonical Anchor discovery binds metadata to the client resource URL", async () => {
  const endpoint = "https://mcp.significanthobbies.com/anchor/mcp";
  const initialize = await worker.fetch(new Request(endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  }), env as HostedWorkerEnv);
  assert.equal(initialize.status, 401);
  const challenge = initialize.headers.get("www-authenticate") ?? "";
  assert.match(challenge, /scope="anchor.read anchor.write"/u);
  const metadataURL = challenge.match(/resource_metadata="([^"]+)"/u)?.[1];
  assert.equal(metadataURL, "https://mcp.significanthobbies.com/.well-known/oauth-protected-resource/anchor/mcp");
  const response = await worker.fetch(new Request(metadataURL!), env as HostedWorkerEnv);
  assert.equal(response.status, 200);
  const metadata = await response.json() as Record<string, unknown>;
  assert.equal(metadata.resource, endpoint);
  assert.equal(new URL(String(metadata.resource)).origin, new URL(endpoint).origin);
  assert.deepEqual(metadata.authorization_servers, [issuer]);
  assert.deepEqual(metadata.scopes_supported, ["anchor.read", "anchor.write"]);
  const foreignMetadata = await worker.fetch(new Request(
    "https://mcp.significanthobbies.com/.well-known/oauth-protected-resource/calorie/mcp",
  ), env as HostedWorkerEnv);
  assert.equal(foreignMetadata.status, 404);
});


test("Anchor delegated consent cannot be expanded by account permissions", async () => {
  const fixture = await signingFixture();
  const anchor = hostedRoute("/anchor/mcp")!;
  const audience = "https://mcp.significanthobbies.com/anchor/mcp";
  const permissions = ["anchor.read", "anchor.write"];
  const request = new Request(audience);
  const readOnly = await verifyAuth0AccessToken(await fixture.token({ audience, permissions, scope: "anchor.read" }), request, anchor, env, fixture.getKey);
  assert.deepEqual(readOnly.scopes, ["anchor.read"]);
  for (const scope of [undefined, null, ["anchor.read", "anchor.write"]]) {
    await assert.rejects(verifyAuth0AccessToken(await fixture.token({ audience, permissions, scope }), request, anchor, env, fixture.getKey));
  }
  const full = await verifyAuth0AccessToken(await fixture.token({ audience, scope: "anchor.read anchor.write" }), request, anchor, env, fixture.getKey);
  assert.deepEqual(full.scopes, permissions);
});


test("Anime List keeps legacy read grants and requires both delegated scopes for writes", async () => {
  const fixture = await signingFixture();
  const anime = hostedRoute("/anime-list/mcp")!;
  const audience = anime.oauthAudience!;
  const permissions = ["anime-list.read", "anime-list.write"];
  for (const scope of [undefined, "anime-list.read", "anime-list.write", "anime-list.read anime-list.write"]) {
    const grant = await verifyAuth0AccessToken(await fixture.token({ audience, permissions, scope }), new Request(audience), anime, env, fixture.getKey);
    assert.deepEqual(grant.scopes, scope === permissions.join(" ") ? permissions : ["anime-list.read"]);
  }
});

test("Anime List advertises read-only OAuth when writes are disabled", async () => {
  const request = new Request("https://anime-mcp.significanthobbies.com/.well-known/oauth-protected-resource/anime-list/mcp");
  for (const [products,expected] of [["anchor",["anime-list.read"]],["anchor,anime-list",["anime-list.read","anime-list.write"]]] as const) {
    const metadata = await handleOAuthMetadataRequest(request, { ...env, MCP_ENABLED_WRITE_PRODUCTS: products });
    assert.deepEqual((await metadata!.json() as {scopes_supported:string[]}).scopes_supported,expected);
  }
});
