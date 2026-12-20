import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { CloudKitError, type CloudKitProduct } from "./cloudkit.js";

export interface OAuthBindings {
  AUTH0_ISSUER: string;
  AUTH0_BROWSER_CLIENT_ID: string;
}

const jwks = new Map<string, JWTVerifyGetKey>();
const subjectPattern = /^google-oauth2\|[A-Za-z0-9._-]{3,256}$/u;

function issuerURL(env: OAuthBindings) {
  const url = new URL(env.AUTH0_ISSUER);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".auth0.com") || url.pathname !== "/" ||
      url.port || url.search || url.hash || url.username || url.password) {
    throw new CloudKitError("unavailable", "Invalid OAuth issuer configuration.");
  }
  return url;
}

function keys(issuer: URL) {
  const current = jwks.get(issuer.href);
  if (current) return current;
  const key = createRemoteJWKSet(new URL(".well-known/jwks.json", issuer));
  jwks.set(issuer.href, key);
  return key;
}

export async function verifyProductGrant(
  request: Request, product: CloudKitProduct, env: OAuthBindings, key?: JWTVerifyGetKey,
) {
  const token = request.headers.get("Authorization")?.match(/^Bearer ([^\s]+)$/u)?.[1];
  if (!token || token.length > 16_384) throw new CloudKitError("unauthorized", "Authorize this product first.");
  try {
    const issuer = issuerURL(env);
    const { payload } = await jwtVerify(token, key ?? keys(issuer), {
      algorithms: ["RS256"],
      issuer: issuer.href,
      audience: product.audience,
      requiredClaims: ["iss", "aud", "sub", "iat", "exp"],
      clockTolerance: 30,
    });
    if (!payload.sub || !subjectPattern.test(payload.sub) || typeof payload.iat !== "number" ||
        typeof payload.exp !== "number" || payload.exp <= payload.iat || payload.exp - payload.iat > 3630) {
      throw new Error("Invalid token claims");
    }
    const scopes = new Set(typeof payload.scope === "string" ? payload.scope.split(/\s+/u) : []);
    if (!scopes.has(product.readScope)) throw new Error("Missing read grant");
    return { subject: payload.sub, write: scopes.has(product.writeScope) };
  } catch {
    throw new CloudKitError("unauthorized", "Authorize this product first.");
  }
}

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array) {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join("")).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

async function derive(browser: string, product: CloudKitProduct, label: string) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`${label}:${product.id}:${browser}`))));
}

function redirectURL(product: CloudKitProduct) {
  return `${product.origin}/icloud/connect/oauth-callback`;
}

/** A public Auth0 browser client with PKCE; the pairing cookie is the secret
 * from which we derive product-bound verifier and nonce values. */
export async function browserAuthorizationURL(
  product: CloudKitProduct, env: OAuthBindings, browser: string, state: string,
) {
  if (!env.AUTH0_BROWSER_CLIENT_ID) throw new CloudKitError("unavailable", "Browser verification is not configured.");
  const verifier = await derive(browser, product, "verifier");
  const nonce = await derive(browser, product, "nonce");
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
  const url = new URL("authorize", issuerURL(env));
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: env.AUTH0_BROWSER_CLIENT_ID,
    redirect_uri: redirectURL(product),
    scope: "openid",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
    connection: "google-oauth2",
  }).toString();
  return url.href;
}

export async function exchangeBrowserIdentity(
  product: CloudKitProduct, env: OAuthBindings, browser: string, code: string, expectedSubject: string | null,
  key?: JWTVerifyGetKey,
) {
  if (!code || code.length > 4096 || (expectedSubject !== null && !subjectPattern.test(expectedSubject))) {
    throw new CloudKitError("account_mismatch", "Start a new connection from the MCP and verify the Google account used by the MCP.");
  }
  try {
    const issuer = issuerURL(env);
    const response = await fetch(new URL("oauth/token", issuer), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: env.AUTH0_BROWSER_CLIENT_ID,
        redirect_uri: redirectURL(product),
        code,
        code_verifier: await derive(browser, product, "verifier"),
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error("OAuth exchange failed");
    const token = await response.json() as { id_token?: string };
    if (!token.id_token) throw new Error("Missing signed identity");
    const { payload } = await jwtVerify(token.id_token, key ?? keys(issuer), {
      algorithms: ["RS256"],
      issuer: issuer.href,
      audience: env.AUTH0_BROWSER_CLIENT_ID,
      requiredClaims: ["iss", "aud", "sub", "exp", "iat", "nonce"],
      maxTokenAge: "10m",
      clockTolerance: 30,
    });
    if (payload.aud !== env.AUTH0_BROWSER_CLIENT_ID || !payload.sub || !subjectPattern.test(payload.sub) || (expectedSubject !== null && payload.sub !== expectedSubject) || payload.nonce !== await derive(browser, product, "nonce")) {
      throw new Error("Identity mismatch");
    }
    return payload.sub;
  } catch {
    throw new CloudKitError("account_mismatch", "Start a new connection from the MCP and verify the Google account used by the MCP.");
  }
}
