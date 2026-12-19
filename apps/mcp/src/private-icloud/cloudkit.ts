/**
 * The product supplies its own CloudKit container, public origin and API token.
 * Only fixed CloudKit Web Services operations are reachable from this client.
 */
export interface CloudKitProduct {
  id: string;
  displayName: string;
  container: string;
  origin: string;
  audience: string;
  readScope: string;
  writeScope: string;
}

export type CloudObject = Record<string, unknown>;
export type CloudOperation = "users/current" | "zones/list" | "zones/lookup" | "zones/modify" |
  "changes/zone" | "records/query" | "records/lookup" | "records/modify";

const cloudOperations = new Set<CloudOperation>(["users/current", "zones/list", "zones/lookup", "zones/modify", "changes/zone", "records/query", "records/lookup", "records/modify"]);

export class CloudKitError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export function asObject(value: unknown): CloudObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CloudKitError("invalid_response", "Apple returned an invalid response.");
  }
  return value as CloudObject;
}

export function asObjects(value: unknown): CloudObject[] {
  if (!Array.isArray(value)) throw new CloudKitError("invalid_response", "Apple returned an invalid list.");
  return value.map(asObject);
}

export function checkCloudKitError(value: CloudObject) {
  if (!value.serverErrorCode) return;
  switch (value.serverErrorCode) {
    case "AUTHENTICATION_REQUIRED":
      throw new CloudKitError("reconnect_required", "Connect your Apple Account again.");
    case "ZONE_NOT_FOUND":
      throw new CloudKitError("zone_not_found", "The requested private iCloud zone is unavailable.");
    case "CONFLICT":
    case "SERVER_RECORD_CHANGED":
    case "EXISTS":
    case "ALREADY_EXISTS":
      throw new CloudKitError("conflict", "The record changed. Read it again before retrying.");
    case "NOT_FOUND":
    case "UNKNOWN_ITEM":
      throw new CloudKitError("not_found", "The record was not found.");
    default:
      throw new CloudKitError("upstream_error", "Apple could not complete the request.");
  }
}

function apiURL(product: CloudKitProduct, path: CloudOperation, apiToken: string, token?: string) {
  if (!cloudOperations.has(path) || !/^iCloud\.[A-Za-z0-9.-]+$/u.test(product.container)) {
    throw new CloudKitError("unavailable", "Invalid CloudKit container configuration.");
  }
  const url = new URL(`https://api.apple-cloudkit.com/database/1/${product.container}/production/private/${path}`);
  url.searchParams.set("ckAPIToken", apiToken);
  if (token) url.searchParams.set("ckWebAuthToken", token);
  return url;
}

async function cloudFetch(product: CloudKitProduct, url: URL, body?: CloudObject, timeoutMs = 8_000) {
  try {
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: { Accept: "application/json", "Content-Type": "application/json", Origin: product.origin },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status >= 300 && response.status < 400) throw new Error("Unexpected redirect");
    return { response, data: asObject(await response.json()) };
  } catch {
    throw new CloudKitError("upstream_error", "Apple did not return a usable response.");
  }
}

export async function appleSignInURL(product: CloudKitProduct, apiToken: string) {
  const { data } = await cloudFetch(product, apiURL(product, "users/current", apiToken));
  if (data.serverErrorCode !== "AUTHENTICATION_REQUIRED" || typeof data.redirectURL !== "string") {
    throw new CloudKitError("apple_sign_in_unavailable", "Apple Account sign-in is unavailable.");
  }
  const url = new URL(data.redirectURL);
  if (url.protocol !== "https:" || url.hostname !== "idmsa.apple.com" || url.username || url.password || url.port) {
    throw new CloudKitError("apple_sign_in_unavailable", "Apple returned an invalid sign-in URL.");
  }
  return url.href;
}

export class CloudKitClient {
  constructor(
    private readonly product: CloudKitProduct,
    private readonly apiToken: string,
    private token: string,
    private readonly persist: (next: string | null) => Promise<void>,
  ) {}

  async request(path: CloudOperation, body?: CloudObject, timeoutMs?: number) {
    let result: Awaited<ReturnType<typeof cloudFetch>>;
    try {
      result = await cloudFetch(this.product, apiURL(this.product, path, this.apiToken, this.token), body, timeoutMs);
    } catch (error) {
      // Apple web tokens are single-use. An interrupted request may have consumed it.
      await this.persist(null);
      throw error;
    }
    const { response, data } = result;
    if (data.serverErrorCode === "AUTHENTICATION_REQUIRED") {
      await this.persist(null);
      checkCloudKitError(data);
    }
    const next = response.headers.get("X-Apple-CloudKit-Web-Auth-Token") ?? data.ckWebAuthToken;
    if (typeof next !== "string" || !next || next.length > 8192) {
      await this.persist(null);
      throw new CloudKitError("reconnect_required", "The Apple session expired. Connect again.");
    }
    // Persist rotation before returning any response, including application errors.
    await this.persist(next);
    this.token = next;
    checkCloudKitError(data);
    if (!response.ok) throw new CloudKitError("upstream_error", "Apple could not complete the request.");
    // Never expose a credential through a product adapter or MCP result.
    const { ckWebAuthToken: _token, ...safeData } = data;
    return safeData;
  }

  async currentAccount() {
    const data = await this.request("users/current");
    if (typeof data.userRecordName !== "string" || !data.userRecordName) {
      throw new CloudKitError("invalid_response", "Apple did not identify the iCloud account.");
    }
    const displayName = [data.firstName, data.lastName]
      .filter((part): part is string => typeof part === "string").join(" ").trim().slice(0, 200);
    return { owner: data.userRecordName, displayName };
  }
}
