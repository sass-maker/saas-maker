import assert from "node:assert/strict";
import test from "node:test";

import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWTVerifyGetKey,
} from "jose";

import { PRIVATE_HOSTED_SCOPES, hostedRoute } from "../hosted.js";
import {
  auth0Issuer,
  authorizeOAuthRequest,
  handleOAuthMetadataRequest,
  type HostedWorkerEnv,
  verifyAuth0AccessToken,
} from "../oauth.js";
import worker from "../worker-entry.js";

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
  audience?: string;
  expiresAt?: number;
  issuedAt?: number;
  issuer?: string;
  permissions?: string[];
  scope?: unknown;
  subject?: string;
}

async function signingFixture(): Promise<{
  getKey: JWTVerifyGetKey;
  token: (overrides?: TokenOverrides) => Promise<string>;
}> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const publicJwk = await exportJWK(publicKey);
  publicJwk.alg = "RS256";
  publicJwk.kid = "auth0-key";
  const getKey = createLocalJWKSet({ keys: [publicJwk] });
  return {
    getKey,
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
