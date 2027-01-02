import { directEndpoints } from "./connections.js";
import { hostedViews } from "./hosted-views.js";
import { visibleCall, type ToolViews } from "./tool-views.js";
import { CallToolResultSchema, InitializeResultSchema, JSONRPCResultResponseSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { APP_DEFINITIONS } from "./apps.js";
import { FLEET_QA_HEADER } from "./techdata-usage.js";
import { HOSTED_ROUTES, hostedRoute, initialOAuthScope, oauthResource, routeForActivation, type HostedRouteDefinition } from "./hosted.js";

const SAAS_MAKER_FIRST_PARTY_MCP_URL = directEndpoints["saas-maker"];
const PROTOCOL_VERSION = "2025-11-25";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1_000_000;
const AUTHORIZATION_SERVER_PATH = "/.well-known/oauth-authorization-server";
const PROTECTED_RESOURCE_PREFIX = "/.well-known/oauth-protected-resource";
const MUTATION_NAME = /(?:^|_)(?:add|create|delete|edit|ingest|log|message|purchase|refresh|remove|save|send|set|sync|update|upload)(?:_|$)/u;

export const PRODUCTION_AUTH0_ISSUER = "https://dev-0suel086hm1blvg7.us.auth0.com/";

interface RepresentativeCall {
  name: string;
  arguments: Record<string, unknown>;
}

interface PaginationCall extends RepresentativeCall {
  limitArgument?: "limit" | "pagesize";
  pageAligned?: boolean;
}

const saasMakerRepresentative: RepresentativeCall = {
  name: "search_public_products",
  arguments: { q: "CodeVetter", limit: 1, offset: 0 },
};
const saasMakerPagination: PaginationCall = { name: "search_public_products", arguments: {} };

const REPRESENTATIVE_CALLS: Readonly<Record<string, RepresentativeCall>> = Object.freeze({
  "starboard": { name: "search_repositories", arguments: { q: "MCP", limit: 1, offset: 0 } },
  "high-signal": { name: "get_daily_brief", arguments: {} },
  techdata: { name: "search_food_products", arguments: { q: "peanut butter", limit: 1, offset: 0 } },
  "significant-hobbies": { name: "search_hobbies", arguments: { q: "astronomy", limit: 1, offset: 0 } },
  paths: { name: "search_lives", arguments: { limit: 1, offset: 0 } },
  "research-papers": { name: "list_hot_papers", arguments: { limit: 1, offset: 0 } },
  "anime-list-public": { name: "search_anime", arguments: { pagesize: 1, offset: 0 } },
  "swe-interview-prep": { name: "get_daily_learning_priority", arguments: {} },
  "saas-maker": saasMakerRepresentative,
  drank: { name: "get_domain_rating", arguments: { domain: "example.com" } },
});

const TECHDATA_COLLECTION_CALLS: Readonly<Record<string, RepresentativeCall>> = {
  "product-hunt-read": { name: "get_product_hunt_product", arguments: { slug: "notion" } },
  "nomad-read": { name: "search_nomad_places", arguments: { limit: 1 } },
  "podcast-episodes-read": { name: "search_podcast_episodes", arguments: { limit: 1 } },
  "research-papers-read": { name: "search_public_papers", arguments: { limit: 1 } },
};

const PAGINATION_CALLS: Readonly<Record<string, PaginationCall>> = Object.freeze({
  "starboard": { name: "search_repositories", arguments: {} },
  "high-signal": { name: "get_daily_signals", arguments: {} },
  techdata: { name: "search_food_products", arguments: {}, pageAligned: true },
  "significant-hobbies": { name: "search_public_timelines", arguments: {} },
  paths: { name: "search_lives", arguments: {} },
  "research-papers": { name: "list_hot_papers", arguments: {} },
  "anime-list-public": { name: "search_anime", arguments: {}, limitArgument: "pagesize" },
  "swe-interview-prep": { name: "search_curriculum", arguments: {} },
  "saas-maker": saasMakerPagination,
});

const PERSONAL_PAGINATION_CALLS: Readonly<Record<string, PaginationCall>> = Object.freeze({
  "calorie": { name: "search_saved_foods", arguments: {} },
  "anime-list": { name: "get_watchlist", arguments: { media_type: "anime", view: "compact" } },
});

type MonitorEvidence = Record<string, boolean | number | string | string[]>;

export interface ProductionMonitorCheck {
  id: string;
  plugin: string;
  status: "failed" | "passed" | "skipped";
  evidence?: MonitorEvidence;
  errorCode?: string;
  skipReason?: string;
}

export interface ProductionMonitorReceipt {
  schemaVersion: 1;
  checkedAt: string;
  expectedWriteProducts?: readonly string[];
  ok: boolean;
  checks: ProductionMonitorCheck[];
  summary: { passed: number; failed: number; skipped: number; total: number };
}

export interface ProductionMonitorOptions {
  fetchImpl?: typeof fetch;
  includePrepared?: boolean;
  includeDirect?: boolean;
  issuer?: string;
  now?: () => Date;
  personalAuthorizations?: Readonly<Record<string, string>>;
  writeProducts?: readonly string[];
}

class MonitorError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "MonitorError";
  }
}

/**
 * Raised when a check cannot be exercised meaningfully against the live data
 * that exists right now — not when the contract is violated. A skip is never a
 * substitute for a failure: only a check that proved nothing may skip.
 */
class MonitorSkip extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "MonitorSkip";
  }
}

function asRecord(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new MonitorError(code);
  return value as Record<string, unknown>;
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : undefined;
}

function structuredItemCount(content: Record<string, unknown>): number {
  if (Array.isArray(content.items)) return content.items.length;
  if (content.item && typeof content.item === "object" && !Array.isArray(content.item)) return 1;
  if (Array.isArray(content.data)) return content.data.length;
  if (!content.data || typeof content.data !== "object" || Array.isArray(content.data)) return 0;
  const data = content.data as Record<string, unknown>;
  for (const key of ["items", "filteredList", "results"] as const) {
    if (Array.isArray(data[key])) return data[key].length;
  }
  return 1;
}

interface StructuredPage {
  items: unknown[];
  total: number;
  nextOffset?: number | null;
  hasMore?: boolean;
}

function structuredPage(content: Record<string, unknown>): StructuredPage {
  const data = content.data && typeof content.data === "object" && !Array.isArray(content.data)
    ? content.data as Record<string, unknown>
    : undefined;
  const items = Array.isArray(content.items)
    ? content.items
    : Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.filteredList)
        ? data.filteredList
        : Array.isArray(data?.results)
          ? data.results
          : undefined;
  const totalValue = content.total ?? data?.total ?? data?.totalFiltered;
  if (!items || typeof totalValue !== "number" || !Number.isInteger(totalValue) || totalValue < 0) {
    throw new MonitorError("pagination_contract_invalid");
  }
  const nextValue = content.nextOffset ?? data?.nextOffset;
  const nextOffset = nextValue === null
    ? null
    : typeof nextValue === "number" && Number.isInteger(nextValue) && nextValue >= 0
      ? nextValue
      : undefined;
  const hasMoreValue = content.hasMore ?? data?.hasMore;
  const hasMore = typeof hasMoreValue === "boolean" ? hasMoreValue : undefined;
  return {
    items,
    total: totalValue,
    ...(nextOffset === undefined ? {} : { nextOffset }),
    ...(hasMore === undefined ? {} : { hasMore }),
  };
}

function itemIdentity(item: unknown): string {
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const record = item as Record<string, unknown>;
    for (const key of ["id", "mal_id", "malId", "slug", "paper_id", "repoId", "full_name"]) {
      const value = record[key];
      if (typeof value === "string" || typeof value === "number") return `${key}:${value}`;
    }
  }
  return JSON.stringify(item);
}

function noStore(response: Response): boolean {
  return response.headers.get("cache-control")?.toLowerCase().split(",")
    .some((part) => part.trim() === "no-store") === true;
}

async function boundedText(response: Response): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    throw new MonitorError("response_too_large");
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new MonitorError("response_too_large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new MonitorError("response_encoding_invalid");
  }
}

async function request(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  try {
    return await fetchImpl(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new MonitorError("request_unavailable");
  }
}

async function json(response: Response, code: string): Promise<Record<string, unknown>> {
  if (!response.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    throw new MonitorError(`${code}_content_type_invalid`);
  }
  try {
    return asRecord(JSON.parse(await boundedText(response)), `${code}_shape_invalid`);
  } catch (error) {
    if (error instanceof MonitorError) throw error;
    throw new MonitorError(`${code}_json_invalid`);
  }
}

function publishedRoutes(includePrepared = false): Array<{ path: string; route: HostedRouteDefinition; origin: string }> {
  return Object.entries(HOSTED_ROUTES).flatMap(([path, route]) => {
    if (!includePrepared && route.productionStatus === "prepared") return [];
    const host = route.challengeSecret || route.publicMonitor ? route.hosts[0] : undefined;
    return host ? [{ path, route, origin: `https://${host}` }] : [];
  });
}

function mcpBody(id: number, method: string, params: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

function mcpHeaders(authorization?: string, protocolVersion = PROTOCOL_VERSION): HeadersInit {
  return {
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
    "Mcp-Protocol-Version": protocolVersion,
    [FLEET_QA_HEADER]: "1",
    ...(authorization ? { Authorization: authorization } : {}),
  };
}

async function mcpPost(
  fetchImpl: typeof fetch,
  url: string,
  id: number,
  method: string,
  params: Record<string, unknown>,
  authorization?: string,
  protocolVersion = PROTOCOL_VERSION,
): Promise<Response> {
  return request(fetchImpl, url, {
    method: "POST",
    headers: mcpHeaders(authorization, protocolVersion),
    body: mcpBody(id, method, params),
  });
}

async function executeCheck(
  id: string,
  plugin: string,
  operation: () => Promise<MonitorEvidence>,
): Promise<ProductionMonitorCheck> {
  try {
    return { id, plugin, status: "passed", evidence: await operation() };
  } catch (error) {
    if (error instanceof MonitorSkip) {
      return { id, plugin, status: "skipped", skipReason: error.reason };
    }
    return {
      id,
      plugin,
      status: "failed",
      errorCode: error instanceof MonitorError ? error.code : "unexpected_failure",
    };
  }
}

async function healthCheck(fetchImpl: typeof fetch, origin: string): Promise<MonitorEvidence> {
  const response = await request(fetchImpl, `${origin}/health`, { headers: { Accept: "application/json" } });
  if (response.status !== 200) throw new MonitorError("health_status_invalid");
  const body = await json(response, "health");
  if (body.ok !== true || body.service !== "fleet-chatgpt-connections") {
    throw new MonitorError("health_contract_invalid");
  }
  return { httpStatus: response.status, service: String(body.service) };
}

function rpcResult(payload: Record<string, unknown>, id: number, errorCode: string): Record<string, unknown> {
  if (payload.id !== id || !JSONRPCResultResponseSchema.safeParse(payload).success) {
    throw new MonitorError(errorCode);
  }
  return asRecord(payload.result, errorCode);
}

async function initializeCheck(
  fetchImpl: typeof fetch,
  mcpUrl: string,
  expectedServerName?: string,
): Promise<MonitorEvidence> {
  const response = await mcpPost(fetchImpl, mcpUrl, 1, "initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "fleet-production-monitor", version: "1.0.0" },
  });
  if (response.status !== 200 || !noStore(response)) throw new MonitorError("initialize_status_invalid");
  const payload = await json(response, "initialize");
  const result = rpcResult(payload, 1, "initialize_result_invalid");
  if (!InitializeResultSchema.safeParse(result).success) throw new MonitorError("initialize_contract_invalid");
  const serverInfo = asRecord(result.serverInfo, "initialize_server_invalid");
  const capabilities = asRecord(result.capabilities, "initialize_contract_invalid");
  asRecord(capabilities.tools, "initialize_contract_invalid");
  if (result.protocolVersion !== PROTOCOL_VERSION || typeof serverInfo.name !== "string" ||
      !serverInfo.name.length || serverInfo.name.length > 120) {
    throw new MonitorError("initialize_contract_invalid");
  }
  if (expectedServerName && serverInfo.name !== expectedServerName) {
    throw new MonitorError("initialize_server_mismatch");
  }
  return { httpStatus: response.status, protocolVersion: PROTOCOL_VERSION, serverName: serverInfo.name };
}

async function toolsCheck(
  fetchImpl: typeof fetch,
  mcpUrl: string,
  expectedNames: string[],
  product?: string,
): Promise<MonitorEvidence> {
  const response = await mcpPost(fetchImpl, mcpUrl, 2, "tools/list", {});
  if (response.status !== 200) throw new MonitorError("tools_status_invalid");
  const payload = await json(response, "tools");
  const result = rpcResult(payload, 2, "tools_result_invalid");
  if (!ListToolsResultSchema.safeParse(result).success) throw new MonitorError("tools_result_invalid");
  if (result.nextCursor !== undefined) throw new MonitorError("tool_catalog_parity_invalid");
  if (!Array.isArray(result.tools) || result.tools.length === 0) throw new MonitorError("tools_empty");
  // The scheduled monitor can lead a Worker rollout. Accept either exact
  // catalog, never a mixture, and invoke the version actually advertised.
  const groups = product && hostedViews(product);
  const views = groups && result.tools.some(tool => Object.hasOwn(groups, tool.name)) ? groups : undefined;
  const names: string[] = [];
  for (const value of result.tools) {
    const tool = asRecord(value, "tool_shape_invalid");
    const annotations = asRecord(tool.annotations, "tool_annotations_invalid");
    if (typeof tool.name !== "string" || annotations.readOnlyHint !== true || annotations.destructiveHint !== false) {
      throw new MonitorError("tool_readonly_contract_invalid");
    }
    if (MUTATION_NAME.test(tool.name)) throw new MonitorError("mutation_tool_advertised");
    const security = Array.isArray(tool.securitySchemes) ? tool.securitySchemes : [];
    if (security.length !== 1 || asRecord(security[0], "tool_security_invalid").type !== "noauth") {
      throw new MonitorError("tool_security_invalid");
    }
    if (views && Object.hasOwn(views, tool.name)) {
      const options = asRecord(asRecord(tool.inputSchema, "tool_shape_invalid").properties, "tool_shape_invalid");
      const choices = views[tool.name]!.choices;
      for (const key of Object.keys(options)) {
        if (!Object.hasOwn(choices, key)) throw new MonitorError("tool_catalog_parity_invalid");
        names.push(choices[key]!);
      }
    } else {
      if (views && visibleCall(views, tool.name, {}).name !== tool.name) throw new MonitorError("tool_catalog_parity_invalid");
      names.push(tool.name);
    }
  }
  names.sort();
  expectedNames.sort();
  if (JSON.stringify(names) !== JSON.stringify(expectedNames)) {
    throw new MonitorError("tool_catalog_parity_invalid");
  }
  return { httpStatus: response.status, toolCount: result.tools.length,
    toolNames: result.tools.map(tool => String(tool.name)).sort(), grouped: Boolean(views) };
}

async function representativeCallCheck(
  fetchImpl: typeof fetch,
  mcpUrl: string,
  call: RepresentativeCall,
  minimumItems = 0,
  views: ToolViews = {},
): Promise<MonitorEvidence> {
  const response = await mcpPost(fetchImpl, mcpUrl, 3, "tools/call", visibleCall(views, call.name, call.arguments));
  if (response.status !== 200) throw new MonitorError("tool_call_status_invalid");
  const payload = await json(response, "tool_call");
  const result = rpcResult(payload, 3, "tool_call_result_invalid");
  if (result.isError === true) throw new MonitorError("tool_call_failed");
  if (!Array.isArray(result.content) || !CallToolResultSchema.safeParse(result).success) throw new MonitorError("tool_call_result_invalid");
  const content = asRecord(result.structuredContent, "tool_call_content_invalid");
  if (content.schemaVersion !== "1" || content.ok !== true || content.tool !== call.name) {
    throw new MonitorError("tool_call_contract_invalid");
  }
  const items = structuredItemCount(content);
  if (items > 1) throw new MonitorError("tool_call_unbounded");
  if (items < minimumItems) throw new MonitorError("tool_call_empty");
  return {
    httpStatus: response.status,
    schemaVersion: "1",
    toolName: call.name,
    itemCount: items,
    truncated: content.truncated === true,
  };
}

async function paginationCheck(
  fetchImpl: typeof fetch,
  mcpUrl: string,
  call: PaginationCall,
  authorization?: string,
  views: ToolViews = {},
): Promise<MonitorEvidence> {
  const pageSize = 2;
  const limitArgument = call.limitArgument ?? "limit";
  const readPage = async (offset: number, id: number) => {
    const response = await mcpPost(
      fetchImpl,
      mcpUrl,
      id,
      "tools/call",
      visibleCall(views, call.name, { ...call.arguments, [limitArgument]: pageSize, offset }),
      authorization,
    );
    if (response.status !== 200) throw new MonitorError("pagination_status_invalid");
    const payload = await json(response, "pagination");
    const result = rpcResult(payload, id, "pagination_result_invalid");
    if (result.isError === true) throw new MonitorError("pagination_call_failed");
    if (!Array.isArray(result.content) || !CallToolResultSchema.safeParse(result).success) throw new MonitorError("pagination_result_invalid");
    return structuredPage(asRecord(result.structuredContent, "pagination_content_invalid"));
  };

  const first = await readPage(0, 7);
  // The three-page probe needs at least three full pages of live data. A
  // small (or momentarily empty) public dataset cannot exercise it, so skip
  // rather than fail: a thin dataset is not a broken pagination contract.
  // Every genuine defect still fails — readPage() throws on a non-200, an
  // isError result, or a malformed page, and the total/continuation/overlap
  // assertions below are unchanged.
  if (first.total < pageSize * 3) {
    throw new MonitorSkip("pagination_dataset_too_small");
  }
  // The dataset is large enough, so an under-filled first page means the
  // upstream ignored the limit argument. That is a real contract violation.
  if (first.items.length !== pageSize) {
    throw new MonitorError("pagination_page_size_invalid");
  }
  const middleCandidate = Math.floor((first.total - pageSize) / 2);
  const middleOffset = call.pageAligned ? Math.floor(middleCandidate / pageSize) * pageSize : middleCandidate;
  const terminalCandidate = first.total - pageSize;
  const terminalOffset = call.pageAligned
    ? Math.floor(Math.max(0, first.total - 1) / pageSize) * pageSize
    : terminalCandidate;
  const terminalSize = Math.min(pageSize, first.total - terminalOffset);
  const [middle, terminal] = await Promise.all([
    readPage(middleOffset, 8),
    readPage(terminalOffset, 9),
  ]);
  if (
    middle.total !== first.total ||
    terminal.total !== first.total ||
    middle.items.length !== pageSize ||
    terminal.items.length !== (call.pageAligned ? terminalSize : pageSize)
  ) {
    throw new MonitorError("pagination_total_unstable");
  }
  if (
    (first.nextOffset !== undefined && first.nextOffset !== pageSize) ||
    (middle.nextOffset !== undefined && middle.nextOffset !== middleOffset + pageSize) ||
    (terminal.nextOffset !== undefined && terminal.nextOffset !== null) ||
    (first.hasMore !== undefined && !first.hasMore) ||
    (middle.hasMore !== undefined && !middle.hasMore) ||
    (terminal.hasMore !== undefined && terminal.hasMore)
  ) {
    throw new MonitorError("pagination_continuation_invalid");
  }
  const identities = [...first.items, ...middle.items, ...terminal.items].map(itemIdentity);
  if (new Set(identities).size !== identities.length) {
    throw new MonitorError("pagination_overlap_invalid");
  }
  return {
    httpStatus: 200,
    toolName: call.name,
    pageSize,
    total: first.total,
    pagesChecked: 3,
  };
}

async function mutationAbsenceCheck(
  fetchImpl: typeof fetch,
  mcpUrl: string,
  plugin: string,
): Promise<MonitorEvidence> {
  const name = `delete_${plugin.replaceAll("-", "_")}`;
  const response = await mcpPost(fetchImpl, mcpUrl, 4, "tools/call", { name, arguments: {} });
  if (response.status !== 200) throw new MonitorError("mutation_probe_status_invalid");
  const payload = await json(response, "mutation_probe");
  const result = rpcResult(payload, 4, "mutation_probe_result_invalid");
  if (!Array.isArray(result.content) || !CallToolResultSchema.safeParse(result).success) throw new MonitorError("mutation_probe_result_invalid");
  if (result.isError !== true) throw new MonitorError("mutation_probe_accepted");
  return { httpStatus: response.status, rejected: true };
}

async function oauthChallengeCheck(
  fetchImpl: typeof fetch,
  origin: string,
  path: string,
  route: HostedRouteDefinition,
): Promise<MonitorEvidence> {
  const response = await mcpPost(fetchImpl, `${origin}${path}`, 5, "initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "fleet-production-monitor", version: "1.0.0" },
  });
  const expectedMetadata = `${origin}${PROTECTED_RESOURCE_PREFIX}${path}`;
  const expectedScopes = initialOAuthScope(route);
  const parameters = bearerChallengeParameters(response.headers.get("www-authenticate") ?? "");
  if (
    response.status !== 401 ||
    !noStore(response) ||
    parameters?.get("resource_metadata") !== expectedMetadata ||
    !expectedScopes ||
    !sameStrings(parameters?.get("scope")?.split(/ +/), expectedScopes.split(/ +/))
  ) {
    throw new MonitorError("oauth_challenge_invalid");
  }
  return { httpStatus: response.status, resourceMetadata: expectedMetadata, scope: route.scope ?? "" };
}

async function protectedResourceCheck(
  fetchImpl: typeof fetch,
  origin: string,
  path: string,
  route: HostedRouteDefinition,
  issuer: string,
): Promise<MonitorEvidence> {
  const url = `${origin}${PROTECTED_RESOURCE_PREFIX}${path}`;
  const response = await request(fetchImpl, url, { headers: { Accept: "application/json" } });
  if (response.status !== 200 || !noStore(response)) throw new MonitorError("resource_status_invalid");
  const metadata = await json(response, "resource");
  const authorizationServers = stringArray(metadata.authorization_servers);
  const scopes = stringArray(metadata.scopes_supported);
  const expectedScopes = route.writeScope ? [route.scope!, route.writeScope] : [route.scope!];
  const bearerMethods = stringArray(metadata.bearer_methods_supported);
  const resource = oauthResource(route, `${origin}${path}`);
  if (
    metadata.resource !== resource ||
    authorizationServers?.length !== 1 || authorizationServers[0] !== issuer ||
    scopes?.length !== expectedScopes.length || !expectedScopes.every((scope) => scopes.includes(scope)) ||
    bearerMethods?.includes("header") !== true
  ) {
    throw new MonitorError("resource_contract_invalid");
  }
  return { httpStatus: response.status, resource, scope: route.scope ?? "", issuer };
}

async function authorizationServerCheck(
  fetchImpl: typeof fetch,
  origin: string,
  issuer: string,
): Promise<MonitorEvidence> {
  const response = await request(fetchImpl, `${origin}${AUTHORIZATION_SERVER_PATH}`, {
    headers: { Accept: "application/json" },
  });
  if (response.status !== 200 || !noStore(response)) throw new MonitorError("oauth_metadata_status_invalid");
  const metadata = await json(response, "oauth_metadata");
  const methods = stringArray(metadata.code_challenge_methods_supported);
  const grants = stringArray(metadata.grant_types_supported);
  if (
    metadata.issuer !== issuer ||
    metadata.authorization_endpoint !== new URL("authorize", issuer).href ||
    metadata.token_endpoint !== new URL("oauth/token", issuer).href ||
    metadata.client_id_metadata_document_supported !== true ||
    methods?.includes("S256") !== true ||
    grants?.includes("authorization_code") !== true ||
    grants?.includes("refresh_token") !== true
  ) {
    throw new MonitorError("oauth_metadata_contract_invalid");
  }
  return { httpStatus: response.status, issuer, pkceS256: true, refreshTokens: true };
}

async function isolationCheck(
  fetchImpl: typeof fetch,
  origin: string,
  wrongPath: string,
): Promise<MonitorEvidence> {
  const response = await mcpPost(fetchImpl, `${origin}${wrongPath}`, 6, "initialize", {});
  if (response.status !== 404) throw new MonitorError("host_isolation_invalid");
  return { httpStatus: response.status, rejectedPath: wrongPath };
}

async function monitorRoute(
  fetchImpl: typeof fetch,
  issuer: string,
  entry: { path: string; route: HostedRouteDefinition; origin: string },
  wrongPath: string,
  personalAuthorization?: string,
): Promise<ProductionMonitorCheck[]> {
  const { path, route, origin } = entry;
  const mcpUrl = `${origin}${path}`;
  const check = (id: string, operation: () => Promise<MonitorEvidence>) => executeCheck(id, route.id, () => {
    if (route.endpointWithheld) throw new MonitorSkip("prepared_endpoint_withheld");
    return operation();
  });
  const checks = [
    check("health", () => healthCheck(fetchImpl, origin)),
    check("host-isolation", () => isolationCheck(fetchImpl, origin, wrongPath)),
  ];
  if (route.audience === "public") {
    const representative = REPRESENTATIVE_CALLS[route.id];
    if (!representative) throw new MonitorError("representative_call_missing");
    const pagination = PAGINATION_CALLS[route.id];
    const catalog = check("tools-readonly", () =>
      toolsCheck(fetchImpl, mcpUrl, route.kind === "adapter" ? Object.keys(route.app.tools) : [...(route.allowedTools ?? [])], route.id));
    const views = catalog.then(result => result.evidence?.grouped ? hostedViews(route.id) : undefined);
    checks.push(
      check("initialize", () => initializeCheck(fetchImpl, mcpUrl)),
      catalog,
      check("representative-read", async () => representativeCallCheck(fetchImpl, mcpUrl, representative, 0, await views)),
      check("mutation-absence", () => mutationAbsenceCheck(fetchImpl, mcpUrl, route.id)),
    );
    if (pagination) {
      checks.push(
        check("pagination", async () => paginationCheck(fetchImpl, mcpUrl, pagination, undefined, await views)),
      );
    }
    if (route.id === "techdata") {
      for (const [checkId, call] of Object.entries(TECHDATA_COLLECTION_CALLS)) {
        checks.push(check(checkId, async () =>
          representativeCallCheck(fetchImpl, mcpUrl, call, 1, await views)));
      }
    }
  } else {
    checks.push(
      check("oauth-challenge", () => oauthChallengeCheck(fetchImpl, origin, path, route)),
      check("oauth-resource", () => protectedResourceCheck(fetchImpl, origin, path, route, issuer)),
      check("oauth-server", () => authorizationServerCheck(fetchImpl, origin, issuer)),
    );
    // Anime List serves public catalog tools at the native MCP endpoint even
    // when its branded connector requires OAuth. Exercise the actual backend.
    if (route.id === "anime-list" && route.kind === "native") {
      checks.push(check("native-public-read", () =>
        representativeCallCheck(fetchImpl, route.upstreamUrl, {
          name: "search_anime",
          arguments: { pagesize: 1, offset: 0 },
        }, 1)));
    }
    const pagination = PERSONAL_PAGINATION_CALLS[route.id];
    if (personalAuthorization && pagination) {
      checks.push(
        check("authenticated-pagination", () =>
          paginationCheck(fetchImpl, mcpUrl, pagination, personalAuthorization)),
      );
    }
  }
  return Promise.all(checks);
}

function monitorFirstPartySaasMaker(fetchImpl: typeof fetch): Promise<ProductionMonitorCheck[]> {
  const app = APP_DEFINITIONS["saas-maker"];
  const url = SAAS_MAKER_FIRST_PARTY_MCP_URL;
  const catalog = executeCheck("first-party-tools-readonly", app.id, () =>
    toolsCheck(fetchImpl, url, Object.keys(app.tools), app.id));
  const views = catalog.then(result => result.evidence?.grouped ? hostedViews(app.id) : undefined);
  return Promise.all([
    executeCheck("first-party-initialize", app.id, () => initializeCheck(fetchImpl, url, app.serverName)),
    catalog,
    executeCheck("first-party-representative-read", app.id, async () =>
      representativeCallCheck(fetchImpl, url, saasMakerRepresentative, 1, await views)),
    executeCheck("first-party-pagination", app.id, async () =>
      paginationCheck(fetchImpl, url, saasMakerPagination, undefined, await views)),
  ]);
}

// Actor-independent probes for first-party routes that the gateway monitor
// does not exercise. URLs, scopes, protocol versions and the only callable
// tools are fixed here; a returned OAuth document cannot choose a probe target.
const ROLEPATCH_PROTOCOL = "2025-06-18";
const ROLEPATCH_MCP = directEndpoints["rolepatch"];
const HIGH_SIGNAL_MCP = directEndpoints["high-signal"];
const HIGH_SIGNAL_TOOLS = [
  "get_daily_brief", "list_news", "get_news", "get_signal", "get_daily_dump",
  "get_source_coverage", "search_signals", "browse_source", "get_track_record", "get_entity",
];
// RolePatch composes resume, tracker, career and career-resume MCP tools.
// The catalog is public, even though private operations need account consent.
// During independent releases accept either complete contract. Never accept
// a mixture of legacy names and grouped tools or a partial group.
const ROLEPATCH_OPTIONS: Record<string, Record<string,string>> = {
  rolepatch_resume_utilities: {
    job: "rolepatch_resolve_job",
    keywords: "rolepatch_check_keywords",
    pdf: "rolepatch_render_resume_pdf"
  },
  rolepatch_read_career: {
    profiles: "rolepatch_profiles_list",
    profile: "rolepatch_profiles_get",
    records: "rolepatch_career_records_list",
    record: "rolepatch_career_records_get"
  },
  rolepatch_edit_career: {
    create_profile: "rolepatch_profiles_create",
    update_profile: "rolepatch_profiles_update",
    archive_profile: "rolepatch_profiles_archive",
    save_record: "rolepatch_career_records_upsert",
    import_records: "rolepatch_career_records_bulk_upsert",
    delete_record: "rolepatch_career_records_delete"
  },
  rolepatch_read_applications: {
    applications: "rolepatch_applications_list",
    application: "rolepatch_applications_get",
    events: "rolepatch_application_events_list"
  },
  rolepatch_edit_applications: {
    create: "rolepatch_applications_create",
    update: "rolepatch_applications_update",
    delete: "rolepatch_applications_delete",
    import: "rolepatch_applications_bulk_upsert",
    add_event: "rolepatch_application_events_add"
  },
  rolepatch_read_materials: {
    materials: "rolepatch_materials_list",
    material: "rolepatch_materials_get",
    versions: "rolepatch_resume_versions_list",
    version: "rolepatch_resume_versions_get"
  },
  rolepatch_edit_materials: {
    save_material: "rolepatch_materials_upsert",
    delete_material: "rolepatch_materials_delete",
    save_version: "rolepatch_resume_versions_save",
    update_version: "rolepatch_resume_versions_update",
    archive_version: "rolepatch_resume_versions_archive"
  }
};
const ROLEPATCH_TOOLS = [
  "rolepatch_resume_profiles", "rolepatch_tailor_resume", "rolepatch_generate_resume",
  ...Object.values(ROLEPATCH_OPTIONS).flatMap(options => Object.values(options)),
];
const ROLEPATCH_SCOPES = [
  "resume", "profile:read", "profile:write", "answers:sensitive",
  "applications:read", "applications:write", "materials:read", "materials:write",
  "resume:generate", "offline_access",
];

interface DirectOAuthRoute {
  plugin: string;
  url: string;
  issuer: string;
  serverMetadata: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  scopes: string[];
  challengeScopes: string[];
  requireNoStore?: boolean;
  protocolVersion?: string;
  protectedRead?: RepresentativeCall;
}

function directInitializeArgs(protocolVersion: string) {
  return {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "fleet-production-monitor", version: "1.0.0" },
  };
}

function sameStrings(value: unknown, expected: string[]): boolean {
  const actual = stringArray(value);
  const sorted = [...expected].sort();
  return !!actual && actual.length === sorted.length &&
    [...actual].sort().every((entry, index) => entry === sorted[index]);
}

async function directRpcResult(response: Response, id: number): Promise<Record<string, unknown>> {
  if (response.status !== 200) throw new MonitorError("direct_rpc_status_invalid");
  let payload: Record<string, unknown>;
  if (response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    const body = await boundedText(response);
    // Stateless Streamable HTTP returns one SSE message for the request.
    const fragments = body.replace(/\r\n?/g, "\n").split("\n\n");
    // EventSource dispatches only after a blank line. An unterminated data
    // event at EOF is discarded, even if its JSON-RPC body is valid.
    if (fragments.pop()?.split("\n").some(line => line.startsWith("data:"))) {
      throw new MonitorError("direct_rpc_sse_invalid");
    }
    const frames = fragments.map((frame) => {
      const lines = frame.split("\n");
      const event = lines.filter(line => line.startsWith("event:") || line === "event").at(-1);
      const eventType = event?.slice(6).replace(/^ /, "") ?? "";
      if (eventType && eventType !== "message") return "";
      return lines.filter(line => line.startsWith("data:") || line === "data")
        .map(line => line.slice(5).replace(/^ /, "")).join("\n");
    }).filter(Boolean);
    if (frames.length !== 1) throw new MonitorError("direct_rpc_sse_invalid");
    try {
      payload = asRecord(JSON.parse(frames[0]!), "direct_rpc_shape_invalid");
    } catch {
      throw new MonitorError("direct_rpc_sse_invalid");
    }
  } else {
    payload = await json(response, "direct_rpc");
  }
  return rpcResult(payload, id, "direct_rpc_contract_invalid");
}

async function directInitializeCheck(
  fetchImpl: typeof fetch, url: string, protocolVersion: string, serverName: string,
): Promise<MonitorEvidence> {
  const response = await mcpPost(fetchImpl, url, 1, "initialize", directInitializeArgs(protocolVersion), undefined, protocolVersion);
  const result = await directRpcResult(response, 1);
  if (!InitializeResultSchema.safeParse(result).success) throw new MonitorError("direct_rpc_result_invalid");
  const server = asRecord(result.serverInfo, "initialize_server_invalid");
  const capabilities = asRecord(result.capabilities, "initialize_contract_invalid");
  asRecord(capabilities.tools, "initialize_contract_invalid");
  if (result.protocolVersion !== protocolVersion || server.name !== serverName ||
      typeof server.version !== "string" || !server.version.length) {
    throw new MonitorError("initialize_contract_invalid");
  }
  return { httpStatus: response.status, protocolVersion, serverName };
}

async function directToolsCheck(
  fetchImpl: typeof fetch, url: string, protocolVersion: string, expected: string[], readOnly: boolean,
): Promise<MonitorEvidence> {
  const response = await mcpPost(fetchImpl, url, 2, "tools/list", {}, undefined, protocolVersion);
  const result = await directRpcResult(response, 2);
  if (!ListToolsResultSchema.safeParse(result).success) throw new MonitorError("direct_rpc_result_invalid");
  // These known catalogs are served as one page. A cursor leaves additional
  // tools unverified and therefore cannot qualify a complete catalog.
  if (result.nextCursor !== undefined) throw new MonitorError("tool_catalog_parity_invalid");
  if (!Array.isArray(result.tools) || !result.tools.length || result.tools.length > 200) {
    throw new MonitorError("tools_empty");
  }
  const names = result.tools.map((value) => {
    const tool = asRecord(value, "tool_shape_invalid");
    if (typeof tool.name !== "string" || !tool.name) throw new MonitorError("tool_shape_invalid");
    if (readOnly) {
      const annotations = asRecord(tool.annotations, "tool_annotations_invalid");
      if (annotations.readOnlyHint !== true || annotations.destructiveHint !== false || MUTATION_NAME.test(tool.name)) {
        throw new MonitorError("tool_readonly_contract_invalid");
      }
    }
    return tool.name;
  });
  if (url === ROLEPATCH_MCP && names.some(name => Object.hasOwn(ROLEPATCH_OPTIONS, name))) {
    const operations = result.tools.flatMap(value => {
      const tool = asRecord(value, "tool_shape_invalid");
      const name = String(tool.name);
      if (!Object.hasOwn(ROLEPATCH_OPTIONS, name)) return [name];
      const options = ROLEPATCH_OPTIONS[name]!;
      const keys = Object.keys(asRecord(asRecord(tool.inputSchema, "tool_shape_invalid").properties, "tool_shape_invalid"));
      if (keys.length !== Object.keys(options).length || keys.some(key => !Object.hasOwn(options,key))) {
        throw new MonitorError("tool_catalog_parity_invalid");
      }
      return Object.values(options);
    });
    if (!Object.keys(ROLEPATCH_OPTIONS).every(name => names.includes(name))) {
      throw new MonitorError("tool_catalog_parity_invalid");
    }
    names.splice(0, names.length, ...operations);
  }
  if (new Set(names).size !== names.length || !expected.every((name) => names.includes(name)) ||
      names.length !== expected.length) {
    throw new MonitorError("tool_catalog_parity_invalid");
  }
  return { httpStatus: response.status, toolCount: names.length, readOnly };
}

async function highSignalDirectRead(fetchImpl: typeof fetch): Promise<MonitorEvidence> {
  const response = await mcpPost(fetchImpl, HIGH_SIGNAL_MCP, 3, "tools/call", {
    name: "get_source_coverage",
    arguments: { samples: 0 },
  });
  const result = await directRpcResult(response, 3);
  if (!Array.isArray(result.content) || !CallToolResultSchema.safeParse(result).success) {
    throw new MonitorError("direct_rpc_result_invalid");
  }
  if (result.isError === true) throw new MonitorError("tool_call_failed");
  const content = asRecord(result.structuredContent, "tool_call_content_invalid");
  const data = asRecord(content.data, "tool_call_content_invalid");
  if (content.schemaVersion !== "2" || content.tool !== "get_source_coverage" ||
      !Array.isArray(data.sources) || !data.sources.length) {
    throw new MonitorError("tool_call_contract_invalid");
  }
  const sourceIds = data.sources.map(value => {
    const source = asRecord(value, "tool_call_contract_invalid");
    if (typeof source.id !== "string" || !source.id.trim().length || source.id !== source.id.trim() || source.id.length > 120 ||
        typeof source.runStatus !== "string" || !["success_with_data", "success_empty", "failed", "parked", "manual", "on_demand", "unknown"].includes(source.runStatus)) {
      throw new MonitorError("tool_call_contract_invalid");
    }
    return source.id;
  });
  if (new Set(sourceIds).size !== sourceIds.length) throw new MonitorError("tool_call_contract_invalid");
  return { httpStatus: response.status, toolName: "get_source_coverage", sourceCount: sourceIds.length };
}

// Require an unambiguous Bearer challenge. Parse complete auth parameters so
// a prefixed parameter or conflicting duplicate cannot impersonate a scope or
// resource_metadata field.
function bearerChallengeParameters(challenge: string): Map<string, string> | null {
  if (challenge.length > 4096 || !/^Bearer\s+/i.test(challenge)) return null;
  const value = challenge.replace(/^Bearer\s+/i, "");
  const fields = new Map<string, string>();
  const parameter = /(?:^|,)\s*([a-zA-Z][a-zA-Z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([!#$%&'*+.^_`|~a-zA-Z0-9-]+))\s*/gy;
  let offset = 0;
  while (offset < value.length) {
    parameter.lastIndex = offset;
    const match = parameter.exec(value);
    if (!match) return null;
    const name = match[1]!.toLowerCase();
    if (fields.has(name)) return null;
    fields.set(name, match[2] === undefined ? match[3]! : match[2].replace(/\\(.)/g, "$1"));
    offset = parameter.lastIndex;
  }
  return fields;
}

async function directOAuthChallengeCheck(fetchImpl: typeof fetch, route: DirectOAuthRoute): Promise<MonitorEvidence> {
  const protocol = route.protocolVersion ?? PROTOCOL_VERSION;
  const method = route.protectedRead ? "tools/call" : "initialize";
  const params = route.protectedRead
    ? { name: route.protectedRead.name, arguments: route.protectedRead.arguments }
    : directInitializeArgs(protocol);
  const response = await mcpPost(fetchImpl, route.url, 4, method, params, undefined, protocol);
  const url = new URL(route.url);
  const resource = `${url.origin}${PROTECTED_RESOURCE_PREFIX}${url.pathname}`;
  const parameters = bearerChallengeParameters(response.headers.get("www-authenticate") ?? "");
  const scopes = parameters?.get("scope")?.split(/ +/);
  if (response.status !== 401 || (route.requireNoStore && !noStore(response)) ||
      parameters?.get("resource_metadata") !== resource || !sameStrings(scopes, route.challengeScopes)) {
    throw new MonitorError("oauth_challenge_invalid");
  }
  return { httpStatus: response.status };
}

async function directOAuthResourceCheck(fetchImpl: typeof fetch, route: DirectOAuthRoute): Promise<MonitorEvidence> {
  const url = new URL(route.url);
  const response = await request(fetchImpl, `${url.origin}${PROTECTED_RESOURCE_PREFIX}${url.pathname}`, {
    headers: { Accept: "application/json" },
  });
  if (response.status !== 200 || (route.requireNoStore && !noStore(response))) {
    throw new MonitorError("resource_status_invalid");
  }
  const metadata = await json(response, "resource");
  if (metadata.resource !== route.url || !sameStrings(metadata.authorization_servers, [route.issuer]) ||
      !sameStrings(metadata.scopes_supported, route.scopes) ||
      !stringArray(metadata.bearer_methods_supported)?.includes("header")) {
    throw new MonitorError("resource_contract_invalid");
  }
  return { httpStatus: response.status };
}

async function directOAuthServerCheck(fetchImpl: typeof fetch, route: DirectOAuthRoute): Promise<MonitorEvidence> {
  const response = await request(fetchImpl, route.serverMetadata, { headers: { Accept: "application/json" } });
  if (response.status !== 200 || (route.requireNoStore && !noStore(response))) {
    throw new MonitorError("oauth_metadata_status_invalid");
  }
  const metadata = await json(response, "oauth_metadata");
  const methods = stringArray(metadata.code_challenge_methods_supported);
  const grants = stringArray(metadata.grant_types_supported);
  if (metadata.issuer !== route.issuer || metadata.authorization_endpoint !== route.authorizationEndpoint ||
      metadata.token_endpoint !== route.tokenEndpoint || !methods?.includes("S256") ||
      !grants?.includes("authorization_code") || !grants.includes("refresh_token")) {
    throw new MonitorError("oauth_metadata_contract_invalid");
  }
  return { httpStatus: response.status };
}

function monitorDirectConnections(
  fetchImpl: typeof fetch, issuer: string, writeProducts?: readonly string[],
): Promise<ProductionMonitorCheck[]> {
  const anchor = HOSTED_ROUTES["/anchor/mcp"]!;
  const activeAnchor = writeProducts ? routeForActivation(anchor, writeProducts) : anchor;
  const anchorChallenge = initialOAuthScope(activeAnchor);
  if (!activeAnchor.scope || !anchorChallenge) throw new MonitorError("oauth_challenge_invalid");
  const oauthRoutes: DirectOAuthRoute[] = [
    {
      plugin: "anchor", url: "https://mcp.significanthobbies.com/anchor/mcp", issuer,
      serverMetadata: "https://mcp.significanthobbies.com/.well-known/oauth-authorization-server",
      authorizationEndpoint: new URL("authorize", issuer).href, tokenEndpoint: new URL("oauth/token", issuer).href,
      scopes: activeAnchor.writeScope ? [activeAnchor.scope, activeAnchor.writeScope] : [activeAnchor.scope],
      challengeScopes: anchorChallenge.split(/ +/),
      requireNoStore: true,
    },
    {
      // This suite measures the expected active production owner connection.
      // A rollback or disablement is a failed expected route, not a vanished
      // observation; the receiving portfolio contract requires every check.
      plugin: "fleet-owner", url: "https://mcp.sassmaker.com/fleet-owner/mcp", issuer,
      serverMetadata: "https://mcp.sassmaker.com/.well-known/oauth-authorization-server",
      authorizationEndpoint: new URL("authorize", issuer).href, tokenEndpoint: new URL("oauth/token", issuer).href,
      scopes: ["fleet-owner.read"], challengeScopes: ["fleet-owner.read"], requireNoStore: true,
    },
    {
      plugin: "domain-inbox", url: directEndpoints["domain-inbox"], issuer: "https://mail.significanthobbies.com",
      serverMetadata: "https://mail.significanthobbies.com/.well-known/oauth-authorization-server",
      authorizationEndpoint: "https://mail.significanthobbies.com/oauth/authorize",
      tokenEndpoint: "https://mail.significanthobbies.com/oauth/token",
      scopes: ["mail:read", "mail:send"], challengeScopes: ["mail:read", "mail:send"],
    },
    {
      plugin: "rolepatch", url: ROLEPATCH_MCP, issuer: "https://rolepatch.com/api/auth",
      serverMetadata: "https://rolepatch.com/.well-known/oauth-authorization-server/api/auth",
      authorizationEndpoint: "https://rolepatch.com/api/auth/oauth2/authorize",
      tokenEndpoint: "https://rolepatch.com/api/auth/oauth2/token",
      scopes: ROLEPATCH_SCOPES, challengeScopes: ["resume", "offline_access"],
      protocolVersion: ROLEPATCH_PROTOCOL, protectedRead: { name: "rolepatch_resume_profiles", arguments: {} },
    },
  ];
  const checks = oauthRoutes.flatMap(route => [
    executeCheck("direct-oauth-challenge", route.plugin, () => directOAuthChallengeCheck(fetchImpl, route)),
    executeCheck("direct-oauth-resource", route.plugin, () => directOAuthResourceCheck(fetchImpl, route)),
    executeCheck("direct-oauth-server", route.plugin, () => directOAuthServerCheck(fetchImpl, route)),
  ]);
  checks.push(
    executeCheck("direct-auth-boundary", "app-health-core", async () => {
      const response = await mcpPost(fetchImpl, directEndpoints["app-health"], 5, "initialize", directInitializeArgs(PROTOCOL_VERSION));
      if (response.status !== 401 || !noStore(response)) throw new MonitorError("direct_auth_boundary_invalid");
      return { httpStatus: response.status };
    }),
    executeCheck("direct-initialize", "rolepatch", () => directInitializeCheck(fetchImpl, ROLEPATCH_MCP, ROLEPATCH_PROTOCOL, "rolepatch-resume")),
    executeCheck("direct-tools-catalog", "rolepatch", () => directToolsCheck(fetchImpl, ROLEPATCH_MCP, ROLEPATCH_PROTOCOL, ROLEPATCH_TOOLS, false)),
    executeCheck("direct-initialize", "high-signal-native", () => directInitializeCheck(fetchImpl, HIGH_SIGNAL_MCP, PROTOCOL_VERSION, "high-signal")),
    executeCheck("direct-tools-read", "high-signal-native", () => directToolsCheck(fetchImpl, HIGH_SIGNAL_MCP, PROTOCOL_VERSION, HIGH_SIGNAL_TOOLS, true)),
    executeCheck("direct-representative-read", "high-signal-native", () => highSignalDirectRead(fetchImpl)),
  );
  return Promise.all(checks);
}

export async function runProductionMonitor(
  options: ProductionMonitorOptions = {},
): Promise<ProductionMonitorReceipt> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const issuer = options.issuer ?? PRODUCTION_AUTH0_ISSUER;
  const entries = publishedRoutes(options.includePrepared).map((entry) => ({
    ...entry, route: options.writeProducts ? routeForActivation(entry.route, options.writeProducts) : entry.route,
  }));
  const expectedRouteCount = options.includePrepared ? 12 : 9;
  if (entries.length !== expectedRouteCount) throw new MonitorError("published_route_count_invalid");
  const hostedChecks = entries.map((entry) => {
    const hostname = new URL(entry.origin).hostname;
    const wrongPath = entries.find(({ path }) => !hostedRoute(path, hostname))?.path;
    if (!wrongPath) {
      throw new MonitorError("isolation_probe_invalid");
    }
    return monitorRoute(
      fetchImpl,
      issuer,
      entry,
      wrongPath,
      options.personalAuthorizations?.[entry.route.id],
    );
  });
  const directChecks = options.includeDirect ? [monitorDirectConnections(fetchImpl, issuer, options.writeProducts)] : [];
  const nested = await Promise.all([...hostedChecks, monitorFirstPartySaasMaker(fetchImpl), ...directChecks]);
  const checks = nested.flat().sort((left, right) =>
    left.plugin.localeCompare(right.plugin) || left.id.localeCompare(right.id)
  );
  const failed = checks.filter((check) => check.status === "failed").length;
  const skipped = checks.filter((check) => check.status === "skipped").length;
  return {
    schemaVersion: 1,
    checkedAt: (options.now ?? (() => new Date()))().toISOString(),
    ...(options.writeProducts ? { expectedWriteProducts: options.writeProducts } : {}),
    ok: failed === 0,
    checks,
    summary: { passed: checks.length - failed - skipped, failed, skipped, total: checks.length },
  };
}
