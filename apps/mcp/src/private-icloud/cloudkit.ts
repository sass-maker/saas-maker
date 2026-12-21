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
export type SessionDisconnectReason = "apple_authentication_rejected" | "replacement_token_missing" |
  "request_interrupted" | "response_unusable" | "credential_unreadable";
export type PersistWebToken = (token: string | null, reason?: SessionDisconnectReason) => Promise<void>;
export type AppleDiagnosticError = "AUTHENTICATION_REQUIRED" | "AUTHENTICATION_FAILED" | "ACCESS_DENIED" |
  "PRIVATE_DB_ACCESS_DISABLED" | "BAD_REQUEST" | "SERVICE_UNAVAILABLE" | "THROTTLED" | "INTERNAL_ERROR" | "OTHER";
export interface AppleRequestDiagnostic {
  status: number | null;
  error: AppleDiagnosticError | null;
  response: "transport_failed" | "http_response" | "invalid_json" | "decoded" | "missing_rotation" | "rotated";
}

function diagnosticError(data: CloudObject, status: number): AppleDiagnosticError | null {
  switch (data.serverErrorCode) {
    case "ACCESS_DENIED":
      return status === 403 && data.reason === "private db access disabled for this account"
        ? "PRIVATE_DB_ACCESS_DISABLED" : "ACCESS_DENIED";
    case "AUTHENTICATION_REQUIRED": case "AUTHENTICATION_FAILED": case "BAD_REQUEST":
    case "SERVICE_UNAVAILABLE": case "THROTTLED": case "INTERNAL_ERROR":
      return data.serverErrorCode;
    default: return data.serverErrorCode ? "OTHER" : null;
  }
}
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
      throw new CloudKitError("reconnect_required", "Connect your Apple Account again using connect_icloud.");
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

async function cloudFetch(product: CloudKitProduct, url: URL, body?: CloudObject, observeStatus?: (status: number) => void) {
  try {
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: { Accept: "application/json", "Content-Type": "application/json", Origin: product.origin },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    observeStatus?.(response.status);
    if (response.status >= 300 && response.status < 400) throw new Error("Unexpected redirect");
    return response;
  } catch {
    throw new CloudKitError("upstream_error", "Apple did not return a usable response.");
  }
}

export type AppleIdentityEndpoint = "caller" | "current";

export interface AppleIdentityDiagnostic {
  status: number | null;
  error: AppleDiagnosticError | null;
  response: "transport_failed" | "http_response" | "invalid_json" | "invalid_identity_list" |
    "missing_record_name" | "conflicting_record_names" | "top_level_record_name" | "lookup_record_name" | "both_record_names";
}

/** A native device token proves only the caller identity through Apple's
 * public user endpoint. Never persist its replacement or authorize a private
 * Web Services request using this token. */
export async function verifyNativeAppleIdentity(product: CloudKitProduct, apiToken: string, webToken: string,
  endpoint: AppleIdentityEndpoint, observe: (diagnostic: AppleIdentityDiagnostic) => void = () => {}) {
  if (!/^iCloud\.[A-Za-z0-9.-]+$/u.test(product.container)) {
    throw new CloudKitError("unavailable", "Invalid CloudKit container configuration.");
  }
  if (endpoint !== "caller" && endpoint !== "current") throw new CloudKitError("unavailable", "Invalid public identity endpoint configuration.");
  const url = new URL(`https://api.apple-cloudkit.com/database/1/${product.container}/production/public/users/${endpoint}`);
  url.searchParams.set("ckAPIToken", apiToken);
  url.searchParams.set("ckWebAuthToken", webToken);
  let response: Response, observedStatus: number | null = null;
  try { response = await cloudFetch(product, url, undefined, status => { observedStatus = status; }); }
  catch (error) {
    observe({ status: observedStatus, error: null, response: observedStatus === null ? "transport_failed" : "http_response" });
    throw error;
  }
  let data: CloudObject;
  try { data = asObject(await response.json()); }
  catch {
    observe({ status: response.status, error: null, response: response.ok ? "invalid_json" : "http_response" });
    throw new CloudKitError("upstream_error", response.ok ? "Apple did not identify the native device account." : "Apple could not verify the native device account.");
  }
  const error = diagnosticError(data, response.status);
  if (!response.ok || error) {
    observe({ status: response.status, error, response: "http_response" });
    throw new CloudKitError("upstream_error", "Apple could not verify the native device account.");
  }
  function invalidIdentity(shape: AppleIdentityDiagnostic["response"]): never {
    observe({ status: response.status, error: null, response: shape });
    throw new CloudKitError("upstream_error", "Apple did not identify the native device account.");
  }
  const recordName = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 512 ? value : null;
  // The documented legacy public users/current endpoint returns its caller's
  // record name at the top level. This qualification alternative is selected
  // before dispatch; never reuse a token on a second endpoint.
  if (endpoint === "current") {
    const current = recordName(data.userRecordName);
    if (!current) return invalidIdentity("missing_record_name");
    if (data.users != null) return invalidIdentity("invalid_identity_list");
    const lookup = data.lookupInfo;
    const lookupName = lookup && typeof lookup === "object" && !Array.isArray(lookup) ? (lookup as CloudObject).userRecordName : undefined;
    const lookupRecordName = recordName(lookupName);
    if (lookupName != null && !lookupRecordName) return invalidIdentity("missing_record_name");
    if (lookupRecordName && lookupRecordName !== current) return invalidIdentity("conflicting_record_names");
    observe({ status: response.status, error: null, response: "top_level_record_name" });
    return current;
  }
  let users: CloudObject[];
  try { users = asObjects(data.users); }
  catch { return invalidIdentity("invalid_identity_list"); }
  if (users.length !== 1) return invalidIdentity("invalid_identity_list");
  const identity = users[0]!;
  const identityError = diagnosticError(identity, response.status);
  if (identityError) {
    observe({ status: response.status, error: identityError, response: "http_response" });
    throw new CloudKitError("upstream_error", "Apple could not verify the native device account.");
  }
  // Apple's UserIdentity may contain only lookupInfo when the caller is not
  // discoverable. Accept only its documented record name, never a name, email
  // or phone number. Two returned record names must agree exactly.
  const lookup = identity.lookupInfo;
  const lookupName = lookup && typeof lookup === "object" && !Array.isArray(lookup) ? (lookup as CloudObject).userRecordName : undefined;
  const topName = identity.userRecordName;
  const top = recordName(topName), nested = recordName(lookupName);
  if ((topName != null && !top) || (lookupName != null && !nested) || (!top && !nested)) return invalidIdentity("missing_record_name");
  if (top && nested && top !== nested) return invalidIdentity("conflicting_record_names");
  observe({ status: response.status, error: null, response: top && nested ? "both_record_names" : top ? "top_level_record_name" : "lookup_record_name" });
  return (top ?? nested)!;
}

export async function appleSignInURL(product: CloudKitProduct, apiToken: string) {
  let data: CloudObject;
  try {
    const response = await cloudFetch(product, apiURL(product, "users/current", apiToken));
    data = asObject(await response.json());
  } catch {
    throw new CloudKitError("apple_sign_in_unavailable", "Apple Account sign-in is unavailable.");
  }
  if (data.serverErrorCode !== "AUTHENTICATION_REQUIRED" || typeof data.redirectURL !== "string") {
    throw new CloudKitError("apple_sign_in_unavailable", "Apple Account sign-in is unavailable.");
  }
  const url = new URL(data.redirectURL);
  if (url.protocol !== "https:" || url.hostname !== "idmsa.apple.com" || url.username || url.password || url.port) {
    throw new CloudKitError("apple_sign_in_unavailable", "Apple returned an invalid sign-in URL.");
  }
  return url.href;
}

function replacementToken(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 8192 ? value : undefined;
}

export class CloudKitClient {
  private requestInFlight = false;

  constructor(
    private readonly product: CloudKitProduct,
    private readonly apiToken: string,
    private token: string | null,
    private readonly persist: PersistWebToken,
    private readonly observe?: (diagnostic: AppleRequestDiagnostic) => void,
  ) {}

  private async saveToken(...change: [token: string] | [token: null, reason: SessionDisconnectReason]) {
    // A failed persistence must never leave an earlier, possibly consumed
    // credential available to another request in the same operation.
    this.token = null;
    await this.persist(change[0], change[1]);
    this.token = change[0];
  }

  private recordDiagnostic(diagnostic: AppleRequestDiagnostic) {
    // An optional diagnostic observer must never interrupt token rotation or
    // disconnection, including if a future consumer fails unexpectedly.
    try { this.observe?.(diagnostic); } catch { /* diagnostics are best effort */ }
  }

  async request(path: CloudOperation, body?: CloudObject) {
    if (this.requestInFlight) throw new CloudKitError("busy", "Another iCloud request is running.");
    if (!this.token) throw new CloudKitError("reconnect_required", "Connect your Apple Account again using connect_icloud.");
    const token = this.token;
    this.token = null;
    this.requestInFlight = true;
    try {
      let response: Response;
      try {
        response = await cloudFetch(this.product, apiURL(this.product, path, this.apiToken, token), body);
      } catch (error) {
        this.recordDiagnostic({ status: null, error: null, response: "transport_failed" });
        // Apple web tokens are single-use. An interrupted request may have consumed it.
        await this.saveToken(null, "request_interrupted");
        throw error;
      }
      this.recordDiagnostic({ status: response.status, error: null, response: "http_response" });
      if (response.status === 401 || response.status === 421) {
        void response.body?.cancel().catch(() => {});
        await this.saveToken(null, "apple_authentication_rejected");
        throw new CloudKitError("reconnect_required", "Connect your Apple Account again using connect_icloud.");
      }
      const headerToken = replacementToken(response.headers.get("X-Apple-CloudKit-Web-Auth-Token"));
      let data: CloudObject;
      try {
        data = asObject(await response.json());
      } catch {
        this.recordDiagnostic({ status: response.status, error: null, response: "invalid_json" });
        // The response body may fail after Apple rotated the credential. A valid
        // replacement header remains usable; never retry the previous token.
        if (headerToken) {
          await this.saveToken(headerToken);
        } else {
          await this.saveToken(null, "response_unusable");
        }
        throw new CloudKitError("upstream_error", "Apple did not return a usable response.");
      }
      const error = this.observe ? diagnosticError(data, response.status) : null;
      this.recordDiagnostic({ status: response.status, error, response: "decoded" });
      if (data.serverErrorCode === "AUTHENTICATION_REQUIRED" || data.serverErrorCode === "AUTHENTICATION_FAILED") {
        await this.saveToken(null, "apple_authentication_rejected");
        throw new CloudKitError("reconnect_required", "Connect your Apple Account again using connect_icloud.");
      }
      const next = headerToken ?? replacementToken(data.ckWebAuthToken);
      if (!next) {
        this.recordDiagnostic({ status: response.status, error, response: "missing_rotation" });
        await this.saveToken(null, "replacement_token_missing");
        throw new CloudKitError("reconnect_required", "Apple did not return a replacement token. Connect again using connect_icloud.");
      }
      // Persist rotation before returning any response, including application errors.
      await this.saveToken(next);
      this.recordDiagnostic({ status: response.status, error, response: "rotated" });
      checkCloudKitError(data);
      if (!response.ok) throw new CloudKitError("upstream_error", "Apple could not complete the request.");
      // Never expose a credential through a product adapter or MCP result.
      const { ckWebAuthToken: _token, ...safeData } = data;
      return safeData;
    } finally {
      this.requestInFlight = false;
    }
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
