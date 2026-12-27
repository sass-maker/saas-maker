import { paths } from "./paths.js";
import { z } from "zod";

import {
  DEFAULT_COLLECTION_LIMIT,
  MAX_COLLECTION_LIMIT,
  commonLimitInput,
  commonOffsetInput,
  type ToolResult,
} from "./contracts.js";
import { asRecord, sanitize, sanitizationTruncated, type Sanitized } from "./sanitize.js";
import { ConnectionError } from "./errors.js";
import { buildFoodProductExport } from "./food-export.js";
import { launchdeskFilters, queryLaunchdeskCatalog } from "./launchdesk-catalog.js";
import { starboardComparisonIds, starboardComparisonOperation } from "./starboard-comparison.js";
import { techDataViewLayoutInput, techDataViewLayoutOperation } from "./techdata-view-layout.js";
import { buildPodcastExport, type PodcastExport } from "./podcast-export.js";
import { buildResearchExport, researchPaperExportPath, type ResearchExport } from "./research-export.js";

export type AppId =
  | "paths"
  | "starboard"
  | "high-signal"
  | "techdata"
  | "calorie"
  | "significant-hobbies"
  | "research-papers"
  | "setline"
  | "swe-interview-prep"
  | "saas-maker"
  | "drank";

export interface ToolDefinition {
  title: string;
  description: string;
  inputSchema: Record<string, z.ZodType>;
  operation: string;
  mode: string;
  collectionKeys?: readonly string[];
  mergeCollections?: boolean;
  collectionKeyByArgument?: {
    argument: string;
    values: Readonly<Record<string, string>>;
  };
  requireCollection?: boolean;
  detail?: boolean;
  localQuery?: boolean;
  detailCollectionKeys?: readonly string[];
  detailArgument?: string;
  detailFields?: readonly string[];
  exactCollectionDetail?: {
    idFields: readonly string[];
    disambiguateBy?: string;
  };
  localFilters?: Record<string, readonly string[]>;
  localPagination?: "source-total" | "collection-length";
  cursorPagination?: boolean;
  requireAvailable?: boolean;
  nestedCollection?: string;
  preserveSourceEvidence?: boolean;
  preserveSnapshotMetadata?: boolean;
  labelFieldsFromSchema?: boolean;
  boundedSourceCollection?: boolean;
  foodProductExport?: boolean;
  podcastExport?: PodcastExport;
  researchExport?: ResearchExport;
  highSignalBriefSection?: boolean;
}

export interface AppDefinition {
  id: AppId;
  name: string;
  serverName: string;
  baseUrl: string;
  baseUrlEnv: string;
  tokenEnv?: string;
  tokenPrefix?: string;
  instructions: string;
  tools: Record<string, ToolDefinition>;
  operations: Record<
    string,
    {
      path: (args: Record<string, unknown>) => string;
      auth?: boolean;
      baseUrl?: string;
      mode?: string;
      foodEnvelope?: true;
      invalidRequestMessage?: string;
      responseFormat?: "markdown";
      goneMessage?: string;
      fallback?: {
        baseUrl: string;
        path: (args: Record<string, unknown>) => string;
        mode: string;
      };
    }
  >;
}

const boundedText = z.string().trim().min(1).max(200);
const optionalQuery = z.string().trim().max(200).optional();
const stableId = z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9._:@/-]+$/);
const foodProductId = z.string().trim().regex(/^prd_[a-f0-9]{24}$/u);
function foodSearchTermCount(value: string): number {
  const normalized = value
    .replace(/[™®©]/gu, "")
    .replace(/[βΒ]/gu, " beta ")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/&/gu, " and ")
    .replace(/[^a-z0-9]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
  return normalized ? normalized.split(" ").length : 0;
}
const foodSearchQuery = z.string().trim().max(200)
  .refine((value) => foodSearchTermCount(value) <= 12, "Use at most 12 search terms.")
  .optional();
const foodProductCategory = z.enum([
  "protein_powder", "protein_bar", "protein_snack", "soy_product", "dairy",
  "plant_dairy", "ready_to_drink", "breakfast", "spread", "other",
]);
const slug = z.string().trim().min(1).max(160).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const timezone = z.string().trim().min(1).max(100).default("UTC");
const publicHostname = z.string().trim().min(3).max(253).transform((value, context) => {
  const candidate = value.includes("://") ? value : `https://${value}`;
  try {
    const url = new URL(candidate);
    const hostname = url.hostname.toLocaleLowerCase().replace(/^www\./u, "");
    const labels = hostname.split(".");
    const validDnsName = labels.length >= 2 && labels.every((label) =>
      /^(?!-)[a-z0-9-]{1,63}(?<!-)$/u.test(label)
    );
    const ipv4 = labels.length === 4 && labels.every((label) => /^\d{1,3}$/u.test(label));
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !validDnsName || ipv4 || hostname.includes(":") ||
      hostname === "localhost" || hostname.endsWith(".local")) {
      context.addIssue({ code: "custom", message: "Enter a public domain hostname." });
      return z.NEVER;
    }
    return hostname;
  } catch {
    context.addIssue({ code: "custom", message: "Enter a valid public domain hostname." });
    return z.NEVER;
  }
});

function queryPath(path: string, values: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

function calorieHistoryPath(args: Record<string, unknown>): string {
  const start = typeof args.start === "string" ? Date.parse(`${args.start}T00:00:00Z`) : Number.NaN;
  const end = typeof args.end === "string" ? Date.parse(`${args.end}T00:00:00Z`) : Number.NaN;
  const inclusiveDays = Math.round((end - start) / 86_400_000) + 1;
  if (!Number.isFinite(inclusiveDays) || inclusiveDays < 1 || inclusiveDays > 366) {
    throw new ConnectionError(
      "invalid_input",
      "Nutrition history must use a valid inclusive range of 366 days or fewer.",
    );
  }
  return queryPath("/api/mcp/history", {
    start: args.start,
    end: args.end,
    timezone: args.timezone,
    limit: args.limit,
    offset: args.offset,
  });
}

function foodProductSearchPath(args: Record<string, unknown>): string {
  const limit = readLimit(args);
  const offset = readOffset(args);
  if (offset % limit !== 0) {
    throw new ConnectionError("invalid_input", "Food catalog offsets must be a multiple of the requested limit.");
  }
  return queryPath("/api/products", {
    q: args.q,
    category: args.category,
    page: Math.floor(offset / limit) + 1,
    pageSize: limit,
  });
}

function foodProductExportPath(args: Record<string, unknown>): string {
  return queryPath("/api/products", {
    q: args.q,
    category: args.category,
    page: args.page,
    pageSize: args.page_size,
  });
}

function readLimit(args: Record<string, unknown>): number {
  const value = typeof args.limit === "number" ? args.limit : DEFAULT_COLLECTION_LIMIT;
  return Math.min(Math.max(value, 1), MAX_COLLECTION_LIMIT);
}

function readOffset(args: Record<string, unknown>): number {
  return typeof args.offset === "number" && args.offset >= 0 ? args.offset : 0;
}

function objectValue(payload: unknown, key: string): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  return (payload as Record<string, unknown>)[key];
}

function findCollection(payload: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(payload)) return payload;
  for (const key of keys) {
    const value = objectValue(payload, key);
    if (Array.isArray(value)) return value;
  }
  return [];
}

function findCollections(payload: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(payload)) return payload;
  return keys.flatMap((key) => {
    const value = objectValue(payload, key);
    return Array.isArray(value) ? value : [];
  });
}

function hasCollection(payload: unknown, keys: readonly string[]): boolean {
  if (Array.isArray(payload)) return true;
  return keys.some((key) => Array.isArray(objectValue(payload, key)));
}

function explicitTotal(payload: unknown): number | undefined {
  for (const key of ["total", "totalFiltered", "count", "totalCount"]) {
    const value = objectValue(payload, key);
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  }
  const page = objectValue(payload, "page");
  const nested = objectValue(page, "total");
  if (typeof nested === "number" && Number.isFinite(nested) && nested >= 0) {
    return Math.floor(nested);
  }
  const paginationTotal = objectValue(objectValue(payload, "pagination"), "total");
  if (typeof paginationTotal === "number" && Number.isFinite(paginationTotal) && paginationTotal >= 0) {
    return Math.floor(paginationTotal);
  }
  return undefined;
}

function explicitPage(payload: unknown):
  | { total?: number; nextOffset?: number | null }
  | undefined {
  const page = objectValue(payload, "page") ?? objectValue(payload, "pagination");
  if (!page || typeof page !== "object" || Array.isArray(page)) return undefined;
  const totalValue = objectValue(page, "total");
  const nextValue = objectValue(page, "nextOffset");
  const total =
    typeof totalValue === "number" && Number.isFinite(totalValue) && totalValue >= 0
      ? Math.floor(totalValue)
      : undefined;
  const nextOffset =
    nextValue === null
      ? null
      : typeof nextValue === "number" && Number.isFinite(nextValue) && nextValue >= 0
        ? Math.floor(nextValue)
        : undefined;
  return { ...(total === undefined ? {} : { total }), ...(nextOffset === undefined ? {} : { nextOffset }) };
}

function explicitFreshness(payload: unknown): string | undefined {
  for (const key of ["freshness", "generatedAt", "updatedAt", "publishedAt", "collectedAt", "exportedAt", "asOf", "date"]) {
    const value = objectValue(payload, key);
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) {
      const timestamp = value < 10_000_000_000 ? value * 1000 : value;
      const date = new Date(timestamp);
      if (!Number.isNaN(date.valueOf())) return date.toISOString();
    }
  }
  return undefined;
}

function textMatches(item: unknown, query: string): boolean {
  return JSON.stringify(item).toLocaleLowerCase().includes(query.toLocaleLowerCase());
}

function toolCollectionKeys(tool: ToolDefinition, args: Record<string, unknown>): readonly string[] {
  const defaultKeys = tool.collectionKeys ?? ["items"];
  if (!tool.collectionKeyByArgument) return defaultKeys;
  const selected = args[tool.collectionKeyByArgument.argument];
  const key = selected === undefined
    ? undefined
    : tool.collectionKeyByArgument.values[String(selected)];
  return key ? [key] : defaultKeys;
}

function fundingFieldsWithLabels(item: unknown, schema: unknown): Record<string, unknown> {
  if (!item || typeof item !== "object" || Array.isArray(item) || !schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new ConnectionError("invalid_upstream_response", "Funding response is missing its public field schema.");
  }
  const fields = objectValue(item, "fields");
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    throw new ConnectionError("invalid_upstream_response", "Funding response is missing a program field record.");
  }
  const named: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    const label = objectValue(objectValue(schema, key), "name");
    if (typeof label !== "string" || !label.trim() || Object.hasOwn(named, label)) {
      throw new ConnectionError("invalid_upstream_response", "Funding response has an unmapped or duplicate public field.");
    }
    named[label] = value;
  }
  return { ...(item as Record<string, unknown>), fields: named };
}

function snapshotSourceEvidence(payload: unknown): Record<string, unknown> {
  const source = objectValue(payload, "source");
  const exportedAt = objectValue(payload, "exportedAt");
  const collection = objectValue(payload, "collection");
  const count = objectValue(payload, "count");
  const workspaceRebuilt = objectValue(payload, "workspaceRebuilt");
  if (
    typeof source !== "string" || !source.trim() ||
    typeof exportedAt !== "string" || !exportedAt.trim() ||
    typeof collection !== "string" || !collection.trim() ||
    typeof count !== "number" || !Number.isInteger(count) || count < 0 ||
    typeof workspaceRebuilt !== "string" || !workspaceRebuilt.trim()
  ) {
    throw new ConnectionError("invalid_upstream_response", "Funding response is missing its public snapshot evidence.");
  }
  return { snapshot: { source, exportedAt, collection, count, workspaceRebuilt } };
}

type NormalizeOptions = {
  app: AppDefinition;
  toolName: string;
  tool: ToolDefinition;
  payload: unknown;
  args: Record<string, unknown>;
  sourceUrl: string;
  retrievalMode?: string;
  freshness?: string;
};

export function normalizeToolResult(options: NormalizeOptions): ToolResult {
  if (!options.app.operations[options.tool.operation]?.foodEnvelope) return normalizeToolPayload(options);
  const data = objectValue(options.payload, "data");
  const source = objectValue(options.payload, "provenance");
  const sourceName = objectValue(source, "source");
  const sourceUrl = objectValue(source, "sourceUrl");
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      typeof sourceName !== "string" || !sourceName.trim() || typeof sourceUrl !== "string" || !sourceUrl.trim() ||
      (options.tool.operation === "product" && objectValue(data, "id") !== options.args.id)) {
    throw new ConnectionError("invalid_upstream_response", "TechData returned an invalid Food record or source envelope.");
  }
  // A snapshot's HTTP Last-Modified is not the nutrition observation or recipe collection date.
  const { freshness: _snapshotTimestamp, ...recordOptions } = options;
  const result = normalizeToolPayload({ ...recordOptions, payload: data });
  return { ...result, sourceEvidence: { ...result.sourceEvidence, provenance: asRecord(source) } };
}

function normalizeToolPayload(options: NormalizeOptions): ToolResult {
  const { app, toolName, tool, payload, args, sourceUrl, retrievalMode, freshness } = options;
  const launchdeskCatalog = app.id === "saas-maker" && tool.operation === "launchdeskCatalog"
    ? queryLaunchdeskCatalog(payload, args)
    : undefined;
  const resolvedFreshness = freshness ?? explicitFreshness(payload);
  if (app.id === "techdata" && ["redditThreads", "redditThread", "redditCaptureExport"].includes(tool.operation)) {
    verifyRedditCapture(payload, args);
  }
  if (app.id === "high-signal" && tool.operation === "brief" && args.date !== undefined
    && objectValue(payload, "editionDate") !== args.date) {
    throw new ConnectionError("invalid_upstream_response", "High Signal returned a different edition date.");
  }
  const trackRecordCohort = app.id === "high-signal" && tool.operation === "trackRecord"
    ? args.cohort ?? "live"
    : undefined;
  if (trackRecordCohort !== undefined && objectValue(payload, "cohort") !== trackRecordCohort) {
    throw new ConnectionError("invalid_upstream_response", "High Signal returned a different track record cohort.");
  }
  const briefSection = tool.highSignalBriefSection ? highSignalBriefSection(payload, args) : undefined;
  const hitRateLedger = app.id === "high-signal" && tool.operation === "hitRateLedger"
    ? readHighSignalHitRateLedger(payload)
    : undefined;
  const starboardToolCatalog = app.id === "starboard" && tool.operation === "tools"
    ? publicStarboardToolCatalog(payload, args)
    : undefined;
  const retainedSourceEvidence = {
    ...(tool.preserveSourceEvidence && objectValue(payload, "provenance") && typeof objectValue(payload, "provenance") === "object"
      ? {
          provenance: objectValue(payload, "provenance"),
          ...(objectValue(payload, "freshness") === undefined ? {} : { freshness: objectValue(payload, "freshness") }),
          ...(objectValue(payload, "missing") === undefined ? {} : { missing: objectValue(payload, "missing") }),
        }
      : {}),
    ...(tool.preserveSnapshotMetadata ? snapshotSourceEvidence(payload) : {}),
    ...(briefSection ? { brief: briefSection.evidence } : {}),
    ...(hitRateLedger ? { hitRateLedger: hitRateLedger.evidence } : {}),
    ...(trackRecordCohort === undefined ? {} : { trackRecord: { cohort: trackRecordCohort } }),
    ...(app.id === "high-signal" && tool.operation === "sourceAccuracy"
      ? { sourceAccuracy: { cohort: args.cohort ?? "live" } } : {}),
    ...(starboardToolCatalog ? { catalog: starboardToolCatalog.evidence } : {}),
    ...(app.id === "calorie"
      ? { journal: { backend: "legacy-worker-d1", coverage: "legacy-journal" } } : {}),
  };
  const base = {
    schemaVersion: "1" as const,
    ok: true,
    app: app.name,
    tool: toolName,
    generatedAt: new Date().toISOString(),
    ...(resolvedFreshness ? { freshness: resolvedFreshness } : {}),
    retrievalMode: retrievalMode ?? tool.mode,
    hasMore: false,
    truncated: false,
    provenance: [{ label: app.name, url: sourceUrl }],
    ...(Object.keys(retainedSourceEvidence).length ? { sourceEvidence: asRecord(sanitize(retainedSourceEvidence)) } : {}),
  };

  const collectionKeys = toolCollectionKeys(
    tool.detail && tool.detailCollectionKeys ? { ...tool, collectionKeys: tool.detailCollectionKeys } : tool,
    args,
  );
  const collectionPayload = briefSection
    ? { rows: briefSection.rows }
    : hitRateLedger ?? launchdeskCatalog ?? (tool.nestedCollection ? objectValue(payload, "data") ?? payload : payload);
  if (tool.requireCollection && !hasCollection(collectionPayload, collectionKeys)) {
    throw new ConnectionError("invalid_upstream_response", "Application response is missing its public collection.");
  }

  if (tool.researchExport) {
    return {
      ...base,
      ...buildResearchExport({ dataset: tool.researchExport, payload, args, sourceUrl, generatedAt: base.generatedAt }),
    };
  }

  if (tool.podcastExport) {
    return {
      ...base,
      ...buildPodcastExport({ dataset: tool.podcastExport, payload, args, sourceUrl, generatedAt: base.generatedAt }),
    };
  }

  if (tool.foodProductExport) {
    return {
      ...base,
      ...buildFoodProductExport({ payload, args, sourceUrl, generatedAt: base.generatedAt }),
    };
  }

  if (app.id === "starboard" && tool.operation === "toolRepositories") {
    const evidence = publicStarboardToolEvidence(payload, args);
    return {
      ...base,
      item: asRecord(evidence),
      hasMore: evidence.page.hasMore,
      nextOffset: evidence.page.hasMore ? evidence.page.offset + evidence.repos.length : null,
      truncated: sanitizationTruncated(evidence),
    };
  }

  if (tool.detail) {
    let candidate =
      objectValue(payload, "item") ??
      objectValue(payload, "paper") ??
      objectValue(payload, "data") ??
      payload;
    if (app.id === "high-signal" && tool.operation === "labelHitRates") {
      const labels = highSignalLabelHitRates.safeParse(payload);
      if (!labels.success) {
        throw new ConnectionError("invalid_upstream_response", "High Signal returned an invalid label hit-rate ledger.");
      }
      candidate = labels.data;
    }
    if (tool.detailCollectionKeys && tool.detailArgument && tool.detailFields) {
      const expected = String(args[tool.detailArgument]);
      const collection = tool.mergeCollections
        ? findCollections(payload, collectionKeys)
        : findCollection(payload, collectionKeys);
      candidate = collection.find((item) =>
        tool.detailFields!.some((field) => String(objectValue(item, field)) === expected),
      );
      if (candidate === undefined) {
        throw new ConnectionError("not_found", `${tool.title} was not found.`);
      }
    }
    if (tool.exactCollectionDetail) {
      const { idFields, disambiguateBy } = tool.exactCollectionDetail;
      const qualifier = disambiguateBy ? args[disambiguateBy] : undefined;
      const matches = findCollection(collectionPayload, collectionKeys).filter((row) => {
        const id = idFields.map((field) => objectValue(row, field))
          .find((value) => typeof value === "string" && value.length > 0);
        return id === args.id
          && (disambiguateBy === undefined || qualifier === undefined || objectValue(row, disambiguateBy) === qualifier);
      });
      if (matches.length === 0) {
        throw new ConnectionError("not_found", `${tool.title} was not found.`);
      }
      if (matches.length > 1) {
        const hint = disambiguateBy && qualifier === undefined ? ` Supply the exact ${disambiguateBy} from the search result.` : "";
        throw new ConnectionError("invalid_input", `The published ranking contains multiple rows for this identifier.${hint}`);
      }
      candidate = matches[0];
    }
    if (tool.requireAvailable && objectValue(candidate, "available") !== true) {
      throw new ConnectionError("upstream_unavailable", "The public record is temporarily unavailable.");
    }
    return { ...base, item: asRecord(candidate), truncated: sanitizationTruncated(candidate) };
  }

  const offset = readOffset(args);
  const limit = readLimit(args);
  const nestedPayload = tool.nestedCollection ? objectValue(payload, "data") : undefined;
  let source = starboardToolCatalog?.tools ?? (tool.mergeCollections
    ? findCollections(collectionPayload, collectionKeys)
    : findCollection(collectionPayload, collectionKeys));
  if (tool.labelFieldsFromSchema) {
    const schema = objectValue(payload, "schema");
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
      throw new ConnectionError("invalid_upstream_response", "Funding response is missing its public field schema.");
    }
    source = source.map((item) => fundingFieldsWithLabels(item, schema));
  }
  if (tool.cursorPagination) {
    const nextCursor = objectValue(payload, "nextCursor");
    const validCursor = typeof nextCursor === "string" && nextCursor.length > 0 && nextCursor.length <= 512;
    const hasMore = objectValue(payload, "hasMore");
    if ((nextCursor !== null && !validCursor) || hasMore !== validCursor || source.length > limit) {
      throw new ConnectionError("invalid_upstream_response", "Application response has invalid cursor pagination.");
    }
    return {
      ...base,
      items: source.map(asRecord),
      nextCursor: validCursor ? nextCursor : null,
      hasMore: validCursor,
      truncated: source.some((item) => sanitizationTruncated(item)),
    };
  }
  const query = typeof args.q === "string" ? args.q.trim() : "";
  if (tool.localQuery && query) source = source.filter((item) => textMatches(item, query));
  for (const [argument, fields] of Object.entries(tool.localFilters ?? {})) {
    const expected = args[argument];
    if (expected === undefined || expected === null || expected === "") continue;
    source = source.filter((item) =>
      fields.some((field) => {
        const value = objectValue(item, field);
        return String(value) === String(expected) ||
          (value !== undefined && JSON.stringify(value).toLocaleLowerCase().includes(String(expected).toLocaleLowerCase()));
      }),
    );
  }

  if (tool.boundedSourceCollection) {
    const bounded = source.slice(0, MAX_COLLECTION_LIMIT);
    const items = sanitize(bounded) as Sanitized[];
    return { ...base, items: items.map((item) => asRecord(item)), truncated: source.length > bounded.length || bounded.some((item) => sanitizationTruncated(item)) };
  }
  const pagePayload = tool.localPagination === "collection-length" ? undefined : nestedPayload ?? payload;
  const upstreamPage = explicitPage(pagePayload);
  const upstreamTotal = upstreamPage ? upstreamPage.total : explicitTotal(pagePayload);
  const alreadyPaginated = upstreamPage !== undefined || (upstreamTotal !== undefined && !tool.localPagination);
  const page = alreadyPaginated ? source.slice(0, limit) : source.slice(offset, offset + limit);
  const total = upstreamTotal ?? (alreadyPaginated ? undefined : source.length);
  const nextOffset =
    upstreamPage?.nextOffset ??
    (total === undefined ? null : offset + page.length < total ? offset + page.length : null);
  const items = sanitize(page) as Sanitized[];

  return {
    ...base,
    items: items.map((item) => asRecord(item)),
    ...(total === undefined ? {} : { total }),
    nextOffset,
    hasMore: nextOffset !== null,
    truncated:
      starboardToolCatalog?.evidence.sourceWindowMayBeTruncated === true ||
      source.length > page.length ||
      nextOffset !== null ||
      page.some((item) => sanitizationTruncated(item)),
  };
}

const starboardDiscoverMinimum = 10_000;
const starboardToolWindow = 300;
const starboardToolTextFields = ["toolKey", "toolName", "category"] as const;
const starboardToolSummaryFields = [
  ...starboardToolTextFields, "url", "repoCount", "avgConfidence", "maxConfidence",
];

function starboardEvidenceFields(source: unknown, keys: readonly string[]) {
  return Object.fromEntries(
    keys.map((key) => [key, objectValue(source, key)]).filter(([, value]) => value !== undefined),
  );
}

function publicStarboardToolCatalog(payload: unknown, args: Record<string, unknown>) {
  const tools = objectValue(payload, "tools");
  const minConfidence = args.min_confidence ?? 0;
  if (
    objectValue(payload, "scope") !== "discover" ||
    objectValue(payload, "minStars") !== starboardDiscoverMinimum ||
    objectValue(payload, "minConfidence") !== minConfidence ||
    !Array.isArray(tools) || tools.length > starboardToolWindow ||
    tools.some((row) => starboardToolTextFields.some((key) => typeof objectValue(row, key) !== "string"))
  ) {
    throw new ConnectionError("invalid_upstream_response", "Starboard returned a different public tool catalog scope.");
  }
  const query = typeof args.q === "string" ? args.q.toLowerCase() : "";
  const category = typeof args.category === "string" ? args.category.toLowerCase() : "";
  return {
    tools: tools
      .filter((row) =>
        (!category || String(objectValue(row, "category")).toLowerCase() === category) &&
        (!query || starboardToolTextFields.some((key) =>
          String(objectValue(row, key)).toLowerCase().includes(query),
        )),
      )
      .map((row) => starboardEvidenceFields(row, starboardToolSummaryFields)),
    evidence: {
      scope: "discover",
      minStars: starboardDiscoverMinimum,
      minConfidence,
      sourceWindow: starboardToolWindow,
      sourceWindowMayBeTruncated: tools.length === starboardToolWindow,
      ...starboardEvidenceFields(payload, ["disclaimer"]),
    },
  };
}

function publicStarboardToolEvidence(payload: unknown, args: Record<string, unknown>) {
  const summary = objectValue(payload, "tool");
  const repos = objectValue(payload, "repos");
  const page = objectValue(payload, "page");
  if (
    objectValue(payload, "scope") !== "discover" ||
    objectValue(payload, "minStars") !== starboardDiscoverMinimum ||
    objectValue(payload, "minConfidence") !== args.min_confidence ||
    objectValue(summary, "toolKey") !== args.tool ||
    !Array.isArray(repos) || repos.length > readLimit(args) ||
    objectValue(page, "offset") !== readOffset(args) ||
    objectValue(page, "limit") !== readLimit(args) ||
    typeof objectValue(page, "hasMore") !== "boolean"
  ) {
    throw new ConnectionError("invalid_upstream_response", "Starboard returned a different public tool evidence scope.");
  }
  return {
    scope: "discover",
    minStars: starboardDiscoverMinimum,
    minConfidence: args.min_confidence,
    ...starboardEvidenceFields(payload, ["disclaimer"]),
    tool: starboardEvidenceFields(
      summary, starboardToolSummaryFields,
    ),
    repos: repos.map((repo) => ({
      ...starboardEvidenceFields(
        repo, ["id", "full_name", "html_url", "language", "stargazers_count", "archived", "updated_at"],
      ),
      evidence: starboardEvidenceFields(objectValue(repo, "tool"), ["confidence", "sources"]),
    })),
    page: {
      offset: readOffset(args),
      limit: readLimit(args),
      hasMore: repos.length > 0 && objectValue(page, "hasMore") === true,
    },
  };
}

const starboard: AppDefinition = {
  id: "starboard",
  name: "Starboard",
  serverName: "fleet-starboard-readonly",
  baseUrl: "https://starboard.codevetter.com",
  baseUrlEnv: "STARBOARD_API_URL",
  instructions:
    "Read-only public repository and tool intelligence. Never access private repositories, saved lists, discussions, jobs, or raw databases.",
  operations: {
    discover: {
      path: (a) =>
        queryPath("/api/discover", {
          q: a.q,
          language: a.language,
          tool: a.tool,
          sort: a.sort,
          reverse: a.reverse,
          limit: a.limit,
          offset: a.offset,
        }),
    },
    repository: {
      path: (a) =>
        queryPath(`/api/repos/${encodeURIComponent(String(a.id))}`, { catalogOnly: 1 }),
    },
    relatedRepositories: {
      path: (a) =>
        queryPath(`/api/repos/${encodeURIComponent(String(a.id))}/similar`, {
          catalogOnly: 1,
          scope: "global",
          limit: a.limit,
        }),
    },
    preview: { path: (a) => queryPath("/api/project-preview", { repository: a.url }) },
    catalogUpdates: { path: (a) => queryPath("/api/catalog-updates", { limit: a.limit }) },
    tools: {
      path: (a) =>
        queryPath("/api/tools", {
          scope: "discover",
          min_confidence: a.min_confidence ?? 0,
          min_stars: starboardDiscoverMinimum,
          limit: starboardToolWindow,
        }),
    },
    toolRepositories: {
      path: (a) => queryPath("/api/tools", {
        scope: "discover",
        tool: a.tool,
        min_stars: starboardDiscoverMinimum,
        min_confidence: a.min_confidence,
        q: a.q,
        limit: a.limit,
        offset: a.offset,
      }),
    },
  },
  tools: {
    search_repositories: {
      title: "Search public repositories",
      description: "Search Starboard's public repository catalog with bounded filters and optional reverse sorting.",
      inputSchema: {
        q: optionalQuery,
        language: z.string().trim().max(80).optional(),
        tool: z.string().trim().max(64).regex(/^[a-z0-9][a-z0-9-]*$/).optional(),
        sort: z.enum(["relevance", "stars", "updated", "name", "growth"]).optional(),
        reverse: z.boolean().optional(),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "discover",
      mode: "public-api",
      collectionKeys: ["repos", "items"],
      localQuery: true,
    },
    get_repository: {
      title: "Get public repository",
      description: "Inspect a public catalog repository by stable Starboard identifier.",
      inputSchema: { id: z.number().int().positive() },
      operation: "repository",
      mode: "public-api",
      detail: true,
    },
    compare_repositories: {
      title: "Compare public repositories",
      description: "Compare two to four exact Starboard catalog IDs by stars, language, tags, archive status and repository dates. Returns the available records in input order with their source links. Use search_repositories to find IDs.",
      inputSchema: { repository_ids: starboardComparisonIds },
      operation: starboardComparisonOperation,
      mode: "public-api",
      detail: true,
    },
    get_related_repositories: {
      title: "Find related public repositories",
      description:
        "Find published Starboard repositories related to a public catalog ID. Returns the selected ranking method. Metadata-based results have no semantic similarity score.",
      inputSchema: {
        id: z.number().int().positive(),
        limit: z.number().int().min(1).max(30).default(10),
      },
      operation: "relatedRepositories",
      mode: "public-api",
      detail: true,
      collectionKeys: ["similar"],
      requireCollection: true,
    },
    preview_project: {
      title: "Preview public project",
      description: "Preview a cataloged public GitHub project without saving it.",
      inputSchema: {
        url: z
          .string()
          .url()
          .max(300)
          .refine((value) => new URL(value).hostname === "github.com", "Use a github.com URL."),
      },
      operation: "preview",
      mode: "public-api",
      detail: true,
    },
    list_catalog_updates: {
      title: "Browse Starboard catalog updates",
      description:
        "Browse recently cataloged public GitHub repositories, newest catalog entries first. Returns public repository links, dates Starboard added them, and the catalog refresh summary.",
      inputSchema: { limit: commonLimitInput },
      operation: "catalogUpdates",
      mode: "public-api",
      detail: true,
      collectionKeys: ["changes"],
      requireCollection: true,
    },
    inspect_tool_adoption: {
      title: "Inspect tool adoption",
      description: "Search the public Discover tool adoption catalog by tool name, key, category, and minimum confidence. Pagination applies to matches inside Starboard's 300-entry public window.",
      inputSchema: {
        q: optionalQuery,
        category: z.string().trim().max(80).optional(),
        min_confidence: z.number().int().min(0).max(100).default(0),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "tools",
      mode: "public-api",
      collectionKeys: ["tools", "items"],
      localPagination: "collection-length",
    },
    list_repositories_using_tool: {
      title: "Browse public repositories using a tool",
      description: "Browse Starboard's public tool adoption evidence by exact tool key, with a confidence filter and source paths. Use a toolKey from inspect_tool_adoption.",
      inputSchema: {
        tool: z.string().trim().min(1).max(80).regex(/^[a-z0-9][a-z0-9._+\/-]*$/),
        min_confidence: z.number().int().min(0).max(100).default(0),
        q: z.string().trim().max(120).optional(),
        limit: z.number().int().min(1).max(10).default(5),
        offset: commonOffsetInput,
      },
      operation: "toolRepositories",
      mode: "public-api",
      collectionKeys: ["repos"],
      requireCollection: true,
    },
  },
};

function highSignalBriefSection(payload: unknown, args: Record<string, unknown>) {
  const section = String(args.section);
  const view = args.view === "full" ? "full" : "edition";
  const fullSection = section === "signals" ? "stocks" : section;
  const edition = objectValue(payload, "readerEdition");
  const rows = view === "full" ? objectValue(payload, fullSection) : objectValue(edition, section);
  const editionDate = objectValue(payload, "editionDate");
  const region = objectValue(payload, "region");
  if (!Array.isArray(rows) || typeof editionDate !== "string" || typeof region !== "string") {
    throw new ConnectionError("invalid_upstream_response", "High Signal did not publish the requested edition section.");
  }
  return {
    rows,
    evidence: {
      editionDate,
      region,
      timeZone: objectValue(payload, "timeZone") ?? null,
      publishStatus: objectValue(payload, "publishStatus") ?? null,
      categoryState: objectValue(objectValue(payload, "categoryStates"), fullSection) ?? null,
      section,
      view,
    },
  };
}

const highSignalBriefDate = z.iso.date().optional()
  .describe("An IST calendar date in YYYY-MM-DD format. Older editions require website verification.");
const highSignalBriefRegion = z.enum([
  "global", "north-america", "europe", "south-asia", "east-asia", "southeast-asia", "latam",
]).optional();

const highSignalNewsDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional();
const highSignalCohort = z.enum(["live", "backfill"]).optional()
  .describe("Live published predictions (default) or historical replay (backfill).");

const highSignalLabelStats = z.object({
  n: z.number().int().nonnegative(),
  hits: z.number().int().nonnegative(),
  rate: z.number().min(0).max(1),
});
const highSignalLabelStatsWithLift = highSignalLabelStats.extend({
  lift: z.number().nonnegative().nullable(),
});
const highSignalLabelHitRates = z.object({
  generatedAt: z.iso.datetime({ offset: true }),
  backtestDays: z.number().int().positive(),
  labels: z.object({
    breakout: highSignalLabelStatsWithLift,
    divergence: highSignalLabelStatsWithLift,
  }),
  unlabeled: highSignalLabelStats,
  baseline: highSignalLabelStats,
});

const highSignalHitRateCount = z.number().int().nonnegative();
const highSignalHitRateLedger = z.object({
  dataset: z.literal("high-signal-hit-rate-ledger"),
  license: z.literal("CC-BY-4.0"),
  generatedAt: z.iso.datetime({ offset: true }),
  rows: z.array(z.object({
    signalType: z.string().min(1),
    cohort: z.enum(["live", "backfill"]),
    hit: highSignalHitRateCount,
    miss: highSignalHitRateCount,
    push: highSignalHitRateCount,
    pending: highSignalHitRateCount,
    total: highSignalHitRateCount,
    hitRate: z.number().min(0).max(1).nullable(),
  })),
});

function readHighSignalHitRateLedger(payload: unknown) {
  const ledger = highSignalHitRateLedger.safeParse(payload);
  if (!ledger.success) {
    throw new ConnectionError("invalid_upstream_response", "High Signal returned an invalid public hit-rate ledger.");
  }
  const { rows, ...metadata } = ledger.data;
  return {
    rows,
    evidence: {
      ...metadata,
      totalRows: rows.length,
      downloads: {
        json: "https://highsignal.app/data/hit-rate.json",
        csv: "https://highsignal.app/data/hit-rate.csv",
      },
    },
  };
}

const highSignal: AppDefinition = {
  id: "high-signal",
  name: "High Signal",
  serverName: "fleet-high-signal-readonly",
  baseUrl: "https://highsignal.app",
  baseUrlEnv: "HIGH_SIGNAL_API_URL",
  instructions:
    "Read-only High Signal data. Use list_public_brief_dates to discover public editions, get_daily_brief for edition metadata, and browse_daily_brief_section for the reader selection or full section. Use list_news for the collected news archive and get_news for retained text and provenance. Use get_source_coverage to discover public source IDs and browse_source to inspect collected events. Stable record IDs and UTC Unix timestamps identify records and source captures.",
  operations: {
    brief: {
      baseUrl: "https://api.highsignal.app",
      path: (a) => queryPath("/brief/daily", { region: a.region, date: a.date }),
    },
    briefDates: {
      baseUrl: "https://api.highsignal.app",
      path: () => "/brief/dates",
    },
    news: {
      baseUrl: "https://api.highsignal.app",
      invalidRequestMessage: "Use a news source family or collector ID, set since before until, and reuse a cursor from the same filters.",
      path: (a) => queryPath("/data/news", {
        since: a.since, until: a.until, source: a.source, query: a.query,
        cursor: a.cursor, limit: a.limit,
      }),
    },
    newsRecord: {
      baseUrl: "https://api.highsignal.app",
      path: (a) => `/data/records/${encodeURIComponent(String(a.id))}`,
    },
    feed: { path: () => "/signals.json" },
    trackRecord: {
      baseUrl: "https://api.highsignal.app",
      path: (a) => queryPath("/track-record", { cohort: a.cohort ?? "live" }),
    },
    sourceAccuracy: {
      baseUrl: "https://api.highsignal.app",
      path: () => "/track-record/source-accuracy",
    },
    labelHitRates: {
      baseUrl: "https://api.highsignal.app",
      path: () => "/track-record/labels",
    },
    hitRateLedger: {
      path: () => "/data/hit-rate.json",
    },
    daily: {
      baseUrl: "https://api.highsignal.app",
      path: (a) =>
        queryPath("/data/daily", {
          date: a.date,
        }),
    },
    evidence: {
      baseUrl: "https://api.highsignal.app",
      path: (a) => `/signals/${encodeURIComponent(String(a.slug))}/evidence`,
    },
    entity: {
      baseUrl: "https://api.highsignal.app",
      path: (a) => `/entities/${encodeURIComponent(String(a.entity_id))}`,
    },
    sourceCoverage: {
      baseUrl: "https://api.highsignal.app",
      path: (a) => queryPath("/data/sources", { samples: a.samples }),
    },
    sourceEvents: {
      baseUrl: "https://api.highsignal.app",
      invalidRequestMessage: "Use a source ID from get_source_coverage and pass a cursor from the same source and date filter.",
      path: (a) => queryPath(`/data/sources/${encodeURIComponent(String(a.source_id))}`, {
        date: a.date, cursor: a.cursor, limit: a.limit,
      }),
    },
  },
  tools: {
    // Keep installed connector schemas working when the preferred catalog changes.
    get_daily_brief: {
      title: "Get daily brief",
      description: "Retrieve the current Daily Brief or an exact public edition by IST date. Includes its region, edition date, and publication state. Use browse_daily_brief_section for a paged section.",
      inputSchema: { region: boundedText.optional(), date: highSignalBriefDate },
      operation: "brief", mode: "public-api", detail: true,
    },
    list_public_brief_dates: {
      title: "List public Daily Brief editions",
      description: "List edition dates available without signing in, newest first, with region and citation counts from the public date index. Pass nextOffset to continue.",
      inputSchema: { limit: commonLimitInput, offset: commonOffsetInput },
      operation: "briefDates", mode: "public-api", collectionKeys: ["dates"],
      requireCollection: true, localPagination: "collection-length",
    },
    browse_daily_brief_section: {
      title: "Browse a Daily Brief section",
      description: "Read the reader selection or full published section for a public Daily Brief edition, in source order, with original evidence links. Use nextOffset to continue. Edition news includes related reports.",
      inputSchema: {
        date: highSignalBriefDate,
        region: highSignalBriefRegion,
        section: z.enum(["news", "signals", "ideas", "trends"]),
        view: z.enum(["edition", "full"]).default("edition"),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "brief", mode: "public-api", collectionKeys: ["rows"],
      requireCollection: true, localPagination: "collection-length", highSignalBriefSection: true,
    },
    list_news: {
      title: "List collected news",
      description: "Browse retained news newest first, filtered by publication time, source, or literal topic/entity text. Continue with nextCursor until it is null, including after an empty page.",
      inputSchema: {
        since: highSignalNewsDate.describe("Inclusive publication time, as a UTC calendar date or an ISO timestamp with a timezone."),
        until: highSignalNewsDate.describe("Exclusive publication time, as a UTC calendar date or an ISO timestamp with a timezone."),
        source: z.string().trim().min(1).max(160).regex(/^[a-z0-9._:-]+$/i).optional()
          .describe("Source family or exact collector ID, such as news or news:bbc."),
        query: z.string().trim().min(1).max(160).optional()
          .describe("Literal text in the headline, collected excerpt, or entity ID/name."),
        cursor: z.string().min(1).max(512).optional()
          .describe("Pass nextCursor from the previous page with the same filters."),
        limit: z.number().int().min(1).max(MAX_COLLECTION_LIMIT).default(MAX_COLLECTION_LIMIT),
      },
      operation: "news", mode: "public-api", requireCollection: true, cursorPagination: true,
    },
    get_news: {
      title: "Get news record",
      description: "Retrieve a stable record by ID with High Signal's bounded retained document text, source references, and publication, ingestion, and capture timestamps.",
      inputSchema: {
        id: z.string().min(1).max(160).regex(/^[a-z0-9][a-z0-9._:-]*$/i)
          .describe("A retained record ID from list_news or a Daily Brief source reference."),
      },
      operation: "newsRecord", mode: "public-api", detail: true, requireAvailable: true,
    },
    search_signals: {
      title: "Search signals",
      description: "Search the bounded recent public signal feed. Results retain their original publication dates.",
      inputSchema: { q: optionalQuery, limit: commonLimitInput, offset: commonOffsetInput },
      operation: "feed", mode: "public-api", collectionKeys: ["signals"],
      requireCollection: true, localQuery: true,
    },
    get_signal: {
      title: "Get signal",
      description: "Retrieve an exact published signal from the bounded recent public feed.",
      inputSchema: { slug }, operation: "feed", mode: "public-api", detail: true,
      detailCollectionKeys: ["signals"], detailArgument: "slug", detailFields: ["slug"],
    },
    get_track_record: {
      title: "Get track record",
      description: "Page through live prediction outcomes or historical replay outcomes in a separate cohort. Interpret small resolved samples with care.",
      inputSchema: {
        cohort: highSignalCohort,
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "trackRecord", mode: "public-api", collectionKeys: ["buckets"], requireCollection: true,
    },
    get_source_accuracy: {
      title: "Get source accuracy",
      description: "Read outcome counts and reported hit rates grouped by evidence source class. Live predictions and historical replay are separate cohorts. Interpret small samples with care.",
      inputSchema: {
        cohort: highSignalCohort,
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "sourceAccuracy", mode: "public-api", collectionKeys: ["live"], requireCollection: true,
      collectionKeyByArgument: { argument: "cohort", values: { live: "live", backfill: "backfill" } },
    },
    get_label_hit_rates: {
      title: "Get convergence label hit rates",
      description: "Read the public historical backtest ledger for breakout, divergence and unlabeled convergence. Includes the observation window, original generation time, baseline, counts, rates as fractions, and lift where available. A hit means a published signal followed within 24 hours.",
      inputSchema: {},
      operation: "labelHitRates", mode: "public-api", detail: true,
    },
    get_hit_rate_ledger: {
      title: "Get the published hit-rate ledger",
      description: "Read the downloadable, CC-BY-4.0 High Signal hit-rate dataset. Both complete file links are provided. Each row identifies live forward predictions or historical replay, reports outcome counts, and uses null hit rates when there is no resolved hit-or-miss sample. Use nextOffset for more rows.",
      inputSchema: {
        cohort: z.enum(["live", "backfill"]).optional().describe("Omit to include both distinctly labeled cohorts."),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "hitRateLedger", mode: "public-api", collectionKeys: ["rows"], requireCollection: true,
      localPagination: "collection-length",
      localFilters: { cohort: ["cohort"] },
    },
    get_daily_signals: {
      title: "Get daily signals",
      description: "Retrieve High Signal's evidence-qualified published signals for one India Standard Time (IST) day.",
      inputSchema: {
        date: date.optional().describe("Optional IST date in YYYY-MM-DD format."),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "daily",
      mode: "public-api",
      collectionKeys: ["signals"],
      requireCollection: true,
    },
    get_signal_evidence: {
      title: "Get signal evidence",
      description:
        "Retrieve the canonical evidence events linked to one exact published signal slug.",
      inputSchema: { slug },
      operation: "evidence",
      mode: "public-api",
      detail: true,
    },
    get_entity: {
      title: "Get entity detail",
      description:
        "Return one tracked entity with its supplier/customer/peer relationships, recent published signals, and market quotes. Use for drill-down from a signal or for mapping the spillover graph.",
      inputSchema: {
        entity_id: z.string().trim().min(1).max(160)
          .describe("The canonical High Signal entity ID (e.g. OPENAI, AMZN)."),
      },
      operation: "entity",
      mode: "public-api",
      detail: true,
    },
    get_source_coverage: {
      title: "Get public source coverage",
      description: "List High Signal's public source catalog with source IDs, stored event counts, last observation and run status. Use pagination to read the whole catalog. Optional samples are collected observations. Run status and counts do not verify a claim.",
      inputSchema: {
        samples: z.number().int().min(0).max(3).default(0),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "sourceCoverage", mode: "public-api", collectionKeys: ["sources"],
      requireCollection: true, localPagination: "collection-length",
    },
    browse_source: {
      title: "Browse public source events",
      description: "Browse the public collected events for one exact source ID, newest first. An optional calendar date narrows the results. Pass nextCursor with the same source and date until the cursor is null. Attribute each observation to its original source.",
      inputSchema: {
        source_id: z.string().trim().min(1).max(80).regex(/^[a-z0-9][a-z0-9._:-]*$/i),
        date: date.optional().describe("Calendar date in YYYY-MM-DD format."),
        cursor: z.string().min(1).max(512).optional(),
        limit: commonLimitInput,
      },
      operation: "sourceEvents", mode: "public-api", collectionKeys: ["events"],
      requireCollection: true, cursorPagination: true,
    },
  },
};

const techdataOrigin = "https://data.highsignal.app";
// The other TechData tools already pin their own public API origin.
export function withTechDataFoodSource(app: AppDefinition): AppDefinition {
  const operations = { ...app.operations };
  for (const name of ["products", "foodProductExport", "product", "recipes"]) {
    const original = operations[name]!;
    operations[name] = {
      ...original,
      foodEnvelope: true,
      baseUrl: techdataOrigin,
      path: (args) => original.path(args).replace(/^\/api\//u, "/api/food/"),
    };
  }
  return { ...app, operations };
}

export const PUBLIC_RESEARCH_RANKING_PATHS = { hot: "/data/hot.json", sleepers: "/data/sleepers.json" } as const;
const paperRanking = z.enum(["hot", "sleepers"]);
const paperSource = z.enum(["arxiv", "openreview", "biorxiv", "medrxiv"]);
const paperSort = z.templateLiteral([
  z.enum([
    "title", "year", "primary_category", "citation_count", "cites_per_year", "in_corpus_degree",
    "pagerank_score", "katz_score", "avg_rating", "venue", "decision",
  ]),
  ":",
  z.enum(["asc", "desc"]),
]);

const nomadRange = z.string().trim().max(40)
  .regex(/^(?:-?\d+(?:\.\d+)?)?\.\.(?:-?\d+(?:\.\d+)?)?$/u)
  .refine((value) => value !== "..", "Specify at least one range endpoint.")
  .optional();
const nomadSort = z.string().regex(
  /^-?(?:overall_score|cost|internet_mbps|safety_score_0_to_5|walkability_score_0_to_5|healthcare_score_0_to_5|nightlife_score_0_to_5|air_quality_now|country|name)$/u,
).optional();

const nomadFilters = {
  q: optionalQuery,
  region: z.array(boundedText).max(8).optional(),
  country: z.array(boundedText).max(8).optional(),
  visa: z.array(z.enum(["reported", "not reported"])).max(2).optional(),
  profile: z.enum(["nomad", "expat", "local", "family"]).optional(),
  sort: nomadSort,
  cost: nomadRange,
  internet: nomadRange,
  safety: nomadRange,
  walkability: nomadRange,
  healthcare: nomadRange,
  english: nomadRange,
  female: nomadRange,
  lgbt: nomadRange,
  nightlife: nomadRange,
  cleanliness: nomadRange,
  temp: nomadRange,
  aqi: nomadRange,
};

function techdataFilteredPath(
  route: string,
  scalarFilters: Record<string, unknown>,
  facetFilters: Record<string, unknown>,
): string {
  const url = new URL(queryPath(route, scalarFilters), techdataOrigin);
  for (const [key, values] of Object.entries(facetFilters)) {
    if (Array.isArray(values)) {
      for (const value of values) url.searchParams.append(key, String(value));
    }
  }
  return url.pathname + url.search;
}

function nomadPlacesPath(args: Record<string, unknown>, route = "/api/nomad/places"): string {
  const { region, country, visa, ...scalarFilters } = args;
  return techdataFilteredPath(route, scalarFilters, { region, country, visa });
}

const redditCommunityFilters = {
  q: optionalQuery,
  coverage: z.array(boundedText).max(8).optional(),
  date: z.array(z.string().date()).max(14).optional(),
  sort: z.templateLiteral([
    z.enum(["subreddit", "posts", "comments", "coverage", "date", "dates"]),
    ":",
    z.enum(["asc", "desc"]),
  ]).optional(),
};

function redditCommunityPath(args: Record<string, unknown>, route = "/api/reddit/communities"): string {
  const { coverage, date, ...scalarFilters } = args;
  return techdataFilteredPath(route, scalarFilters, { coverage, date });
}

const redditCaptureInput = {
  subreddit: z.string().regex(/^[A-Za-z0-9_]{2,30}$/u),
  date: z.string().date(),
  revision: z.string().regex(/^(?:[a-f0-9]{12}|[a-f0-9]{40}|[a-f0-9]{64})$/u)
    .describe("Use the source revision from browse_reddit_communities or its first 12 characters."),
};
const redditPostFilters = {
  q: optionalQuery,
  label: z.array(boundedText).max(8).optional(),
  score: nomadRange,
  sort: z.templateLiteral([
    z.enum(["title", "score", "commentCount", "flair", "createdUtc"]),
    ":",
    z.enum(["asc", "desc"]),
  ]).optional(),
};
const redditCaptureGoneMessage = "This Reddit capture has expired or was removed. Use browse_reddit_communities to find a current capture.";

function redditCapturePath(args: Record<string, unknown>, resource: string): string {
  const { subreddit, date, revision, label, post_id: _postId, kind, ...filters } = args;
  const route = `/api/reddit/captures/${encodeURIComponent(String(date))}/${encodeURIComponent(String(subreddit))}/${resource}`;
  const v = String(revision).slice(0, 12);
  if (kind === "comments") return queryPath(route, { v, format: filters.format });
  return techdataFilteredPath(route, { ...filters, v }, { label });
}

function validRedditComment(comment: unknown, postId: unknown) {
  const id = objectValue(comment, "id");
  const parent = objectValue(comment, "parentId");
  // A reply can refer to a parent outside the current page.
  return objectValue(comment, "postId") === postId &&
    typeof id === "string" && /^[a-z0-9]{1,16}$/u.test(id) &&
    typeof parent === "string" && (parent === `t3_${postId}` ||
      (/^t1_[a-z0-9]{1,16}$/u.test(parent) && parent !== `t1_${id}`));
}

function verifyRedditCapture(payload: unknown, args: Record<string, unknown>) {
  const result = objectValue(payload, "data") ?? payload;
  const capture = objectValue(result, "capture");
  const subreddit = objectValue(capture, "subreddit");
  const revision = objectValue(objectValue(capture, "source"), "revision");
  const expires = objectValue(capture, "expiresAt");
  const expiry = typeof expires === "string" ? Date.parse(expires) : Number.NaN;
  if (
    typeof subreddit !== "string" || subreddit.toLowerCase() !== String(args.subreddit).toLowerCase() ||
    objectValue(capture, "date") !== args.date ||
    typeof revision !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision) ||
    (String(args.revision).length === 12 ? revision.slice(0, 12) : revision) !== args.revision ||
    !Number.isFinite(expiry)
  ) {
    throw new ConnectionError("invalid_upstream_response", "TechData returned a different or invalid Reddit capture.");
  }
  if (expiry <= Date.now()) throw new ConnectionError("not_found", redditCaptureGoneMessage);
  if (args.post_id !== undefined) {
    const comments = objectValue(result, "comments");
    if (objectValue(objectValue(result, "post"), "id") !== args.post_id ||
      !Array.isArray(comments) || comments.some((comment) => !validRedditComment(comment, args.post_id))) {
      throw new ConnectionError("invalid_upstream_response", "TechData returned a different Reddit thread.");
    }
  }
  if (args.kind !== undefined) verifyRedditDownload(result, args, subreddit);
}

function verifyRedditDownload(result: unknown, args: Record<string, unknown>, subreddit: string) {
  const rawLink = objectValue(result, "downloadUrl");
  const link = typeof rawLink === "string" && URL.canParse(rawLink) ? new URL(rawLink) : null;
  const expected = new URL(redditCapturePath(args, `export/${encodeURIComponent(String(args.kind))}`), techdataOrigin);
  const canonicalPath = new URL(
    redditCapturePath({ ...args, subreddit }, `export/${encodeURIComponent(String(args.kind))}`),
    techdataOrigin,
  ).pathname;
  const query = new URLSearchParams(link?.search);
  const downloadFlags = query.getAll("download");
  query.delete("download");
  query.sort();
  expected.searchParams.sort();
  if (
    !link || link.origin !== expected.origin ||
    (link.pathname !== expected.pathname && link.pathname !== canonicalPath) ||
    link.username || link.password || link.hash ||
    downloadFlags.length !== 1 || downloadFlags[0] !== "1" ||
    query.toString() !== expected.searchParams.toString() ||
    objectValue(result, "kind") !== args.kind || objectValue(result, "format") !== args.format
  ) {
    throw new ConnectionError("invalid_upstream_response", "TechData returned a different Reddit export.");
  }
}

const productHuntSlug = z.string().trim().min(1).max(200).regex(/^[a-z0-9][a-z0-9-]*$/u);
const fundingProgramSlug = z.string().trim().min(1).max(200).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const publicCatalogDomain = z.string().trim().toLowerCase().max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u)
  .refine((value) => !/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(value), "Enter a hostname, not an IP address.");
const fundingLimitInput = z.number().int().min(1).max(10).default(5);

function productHuntShard(slug: string): string {
  // TechData publishes 256 shards using FNV-1a over the UTF-8 slug.
  let hash = 2166136261;
  for (const byte of new TextEncoder().encode(slug)) {
    hash = Math.imul(hash ^ byte, 16777619) >>> 0;
  }
  return (hash % 256).toString(16).padStart(2, "0");
}

const podcastClaimFilters = {
  q: optionalQuery, person: z.string().trim().min(1).max(120).optional(),
  type: z.enum(["belief", "prediction", "recommendation", "evaluation", "observation", "preference", "commitment", "disagreement", "uncertainty"]).optional(),
  from: z.string().date().optional(), to: z.string().date().optional(),
};

const tabularExportFormat = {
  format: z.enum(["csv", "json"]).default("csv"),
  limit: z.number().int().min(1).max(MAX_COLLECTION_LIMIT).default(20),
  offset: commonOffsetInput,
};

const researchFacet = z.array(boundedText).max(8).optional();
const researchSort = <T extends readonly [string, ...string[]]>(fields: T) =>
  z.templateLiteral([z.enum(fields), ":", z.enum(["asc", "desc"])]).optional();

const techdata: AppDefinition = {
  id: "techdata",
  name: "TechData",
  serverName: "fleet-techdata-readonly",
  baseUrl: "https://food.significanthobbies.com",
  baseUrlEnv: "FOOD_API_URL",
  instructions:
    "Read-only access to TechData's public collections, cross-collection search, Nomad Atlas, public podcast records, packaged foods and vegetarian recipes. Search is bounded and reports source provenance. Product nutrition values retain their source basis (usually per 100 g), observation date, verification status, and source links; do not treat missing or unverified values as zero or verified. Recipe nutrition is a publisher-stated estimate for the publisher's stated serving. The result generatedAt is gateway retrieval time, not data freshness. Recipe collectedAt and each product's nutrition.observedAt describe source-record freshness.",
  operations: {
    collections: {
      baseUrl: techdataOrigin,
      path: () => "/api/collections",
    },
    search: {
      baseUrl: techdataOrigin,
      path: (args) => queryPath("/api/search", { q: args.q, collection: args.collection, limit: args.limit }),
    },
    redditCommunities: {
      baseUrl: techdataOrigin,
      path: redditCommunityPath,
    },
    redditCommunityExport: {
      baseUrl: techdataOrigin,
      path: (args) => redditCommunityPath(args, "/api/reddit/communities/export"),
    },
    workbenchComparison: {
      baseUrl: techdataOrigin,
      path: (args) => queryPath("/api/compare", { records: JSON.stringify(args.records) }),
    },
    redditThreads: {
      baseUrl: techdataOrigin,
      path: (args) => redditCapturePath(args, "posts"),
      goneMessage: redditCaptureGoneMessage,
    },
    redditThread: {
      baseUrl: techdataOrigin,
      path: (args) => redditCapturePath(args, `posts/${encodeURIComponent(String(args.post_id))}`),
      goneMessage: redditCaptureGoneMessage,
    },
    redditCaptureExport: {
      baseUrl: techdataOrigin,
      path: (args) => redditCapturePath(args, `export/${encodeURIComponent(String(args.kind))}`),
      goneMessage: redditCaptureGoneMessage,
    },
    nomadPlaces: {
      baseUrl: techdataOrigin,
      path: nomadPlacesPath,
    },
    nomadExport: {
      baseUrl: techdataOrigin,
      path: (args) => nomadPlacesPath(args, "/api/nomad/export"),
    },
    nomadPlace: {
      baseUrl: techdataOrigin,
      path: (args) => `/api/nomad/places/${encodeURIComponent(String(args.slug))}`,
    },
    nomadComparison: {
      baseUrl: techdataOrigin,
      path: (args) => queryPath("/api/nomad/compare", {
        places: Array.isArray(args.places) ? args.places.join(",") : undefined,
      }),
    },
    podcastEpisodes: {
      baseUrl: techdataOrigin,
      path: (args) => queryPath("/api/podcasts/episodes", { q: args.q, show: args.show, limit: args.limit, offset: args.offset }),
    },
    podcastStats: {
      baseUrl: techdataOrigin,
      path: () => "/api/podcasts/stats",
    },
    podcastEpisode: {
      baseUrl: techdataOrigin,
      path: (args) => `/api/podcasts/episodes/${encodeURIComponent(String(args.id))}`,
    },
    podcastPeople: {
      baseUrl: techdataOrigin,
      path: (args) => queryPath("/api/podcasts/people", { q: args.q, limit: args.limit, offset: args.offset }),
    },
    podcastPerson: {
      baseUrl: techdataOrigin,
      path: (args) => `/api/podcasts/people/${encodeURIComponent(String(args.slug))}`,
    },
    productHuntProduct: {
      baseUrl: techdataOrigin,
      path: (args) => `/data/ph/publication/products/${productHuntShard(String(args.slug))}.json`,
    },
    productHuntCatalog: {
      baseUrl: techdataOrigin,
      path: (args) => queryPath(`/api/ph/catalog/${encodeURIComponent(String(args.page ?? 1))}`, {
        limit: args.limit, offset: args.offset,
      }),
    },
    papers: {
      baseUrl: techdataOrigin,
      path: (args) => queryPath("/api/papers/papers", {
        q: args.q, list: args.list, category: args.category, year: args.year,
        venue: args.venue, decision: args.decision, topic: args.topic, sort: args.sort,
        limit: args.limit, offset: args.offset,
      }),
    },
    paperExport: {
      baseUrl: techdataOrigin,
      path: researchPaperExportPath,
    },
    paperRankings: {
      baseUrl: "https://papers.highsignal.app",
      path: (args) => PUBLIC_RESEARCH_RANKING_PATHS[paperRanking.parse(args.list ?? "hot")],
    },
    paper: {
      baseUrl: techdataOrigin,
      path: (args) => `/api/papers/papers/${encodeURIComponent(String(args.id))}`,
    },
    paperPaths: {
      baseUrl: techdataOrigin,
      path: () => "/api/papers/paths",
    },
    paperPath: {
      baseUrl: techdataOrigin,
      path: (args) => `/api/papers/paths/${encodeURIComponent(String(args.id))}`,
    },
    citedWorks: {
      baseUrl: techdataOrigin,
      path: () => "/api/papers/cited-works",
    },
    researchAuthors: {
      baseUrl: techdataOrigin,
      path: () => "/api/papers/authors",
    },
    podcastClaims: {
      baseUrl: techdataOrigin,
      path: (args) => queryPath("/api/podcasts/claims", {
        q: args.q, person: args.person, type: args.type, from: args.from, to: args.to,
      }),
    },
    podcastClaim: {
      baseUrl: techdataOrigin,
      path: (args) => queryPath(`/api/podcasts/claims/${encodeURIComponent(String(args.id))}`, { context: args.context ? 1 : undefined }),
    },
    products: {
      path: foodProductSearchPath,
    },
    foodProductExport: {
      path: foodProductExportPath,
    },
    product: {
      path: (args) => `/api/products/${encodeURIComponent(String(args.id))}`,
    },
    recipes: {
      path: (args) => queryPath("/api/recipes", {
        q: args.q,
        dietary: args.dietary,
        format: args.format,
        proteinSource: args.proteinSource,
        indiaFit: args.indiaFit,
        sort: args.sort,
      }),
    },
  },
  tools: {
    list_techdata_collections: {
      title: "List TechData collections",
      description:
        "List public datasets, their published provenance and any unavailable collection. Published Product Hunt products support exact slug lookup. Full Product Hunt search runs in the browser.",
      inputSchema: {},
      operation: "collections",
      mode: "public-api",
      collectionKeys: ["collections"],
      requireCollection: true,
    },
    search_techdata: {
      title: "Search TechData",
      description:
        "Search Nomad Atlas, Podcasts, Reddit snapshots, Research Papers and Food. Returns a bounded ranked sample with per-collection status and source provenance. Resolve relative record links against https://data.highsignal.app.",
      inputSchema: {
        q: z.string().trim().min(1).max(120),
        collection: z.enum(["nomad", "podcasts", "reddit", "papers", "food"]).optional(),
        limit: z.number().int().min(1).max(20).default(10),
      },
      operation: "search",
      mode: "public-api",
      detail: true,
      collectionKeys: ["hits"],
      requireCollection: true,
    },
    compare_techdata_records: {
      title: "Compare public TechData records",
      description:
        "Compare two to eight distinct exact public TechData records across collections. Returns source-specific facts, provenance, nutrition denominators and a separate list of unavailable records. Use collection search to find exact IDs. Product Hunt uses the published detail snapshot.",
      inputSchema: {
        records: z.array(z.strictObject({
          collection: z.enum([
            "/nomad/", "/ph/", "/food/products/", "/food/recipes/", "/papers/", "/papers/paths/",
            "/papers/cited/", "/papers/authors/", "/podcasts/", "/podcasts/claims/", "/podcasts/people/",
          ]),
          id: z.string().trim().min(1).max(512),
        })).min(2).max(8).refine(
          (records) => new Set(records.map(({ collection, id }) => JSON.stringify([collection, id]))).size === records.length,
          "Select distinct public records.",
        ),
      },
      operation: "workbenchComparison",
      mode: "public-api",
      detail: true,
    },
    prepare_techdata_view_layout: {
      title: "Prepare a TechData workbench layout link",
      description:
        "Create or reopen a shareable TechData workbench view link with its existing filters and sort, and optionally change visible column IDs or the display mode. Nomad supports auto, cards and table. Podcast claims support quotes and table. Column order and required columns follow the browser view. Reopen the returned URL to use the same layout.",
      inputSchema: techDataViewLayoutInput.shape,
      operation: techDataViewLayoutOperation,
      mode: "view-link",
      detail: true,
    },
    browse_reddit_communities: {
      title: "Browse TechData Reddit communities",
      description:
        "Browse retained public Reddit communities with capture dates, coverage and pinned source revisions. Filter by subreddit, date, or coverage. An expired availability status means the source currently has no retained captures.",
      inputSchema: { ...redditCommunityFilters, limit: commonLimitInput, offset: commonOffsetInput },
      operation: "redditCommunities",
      mode: "public-api",
      detail: true,
      collectionKeys: ["rows"],
      requireCollection: true,
      preserveSourceEvidence: true,
    },
    export_reddit_communities: {
      title: "Export TechData Reddit communities",
      description:
        "Get a CSV or JSON download link for all retained Reddit communities matching the workbench filters. The download rechecks retention when opened and includes source attribution.",
      inputSchema: { ...redditCommunityFilters, ...tabularExportFormat },
      operation: "redditCommunityExport",
      mode: "public-api",
      detail: true,
      preserveSourceEvidence: true,
    },
    browse_reddit_threads: {
      title: "Browse captured TechData Reddit threads",
      description:
        "Filter and page through threads in an exact retained Reddit capture. Search the title and recorded body, filter by post label or score, and use the thread ID to open its retained detail. Requires a date and source revision from the community catalog.",
      inputSchema: { ...redditCaptureInput, ...redditPostFilters, limit: commonLimitInput, offset: commonOffsetInput },
      operation: "redditThreads",
      mode: "public-api",
      detail: true,
      collectionKeys: ["rows"],
      requireCollection: true,
      preserveSourceEvidence: true,
    },
    get_reddit_thread: {
      title: "Read a captured TechData Reddit thread",
      description:
        "Read one thread from an exact retained capture, including its body and a page of retained comments with parent IDs. Offset pages comments, and retainedComments is the total retained for this thread. Authors are omitted.",
      inputSchema: {
        ...redditCaptureInput,
        post_id: z.string().regex(/^[a-z0-9]{1,16}$/u),
        limit: z.number().int().min(1).max(20).default(10),
        offset: commonOffsetInput,
      },
      operation: "redditThread",
      mode: "public-api",
      detail: true,
      collectionKeys: ["comments"],
      requireCollection: true,
      preserveSourceEvidence: true,
    },
    export_reddit_capture: {
      title: "Export a captured TechData Reddit revision",
      description:
        "Prepare a CSV or JSON link for filtered posts or all retained comments in an exact capture. Post filters only apply to posts. Opening the link checks retention and revocation again.",
      inputSchema: {
        ...redditCaptureInput,
        ...redditPostFilters,
        kind: z.enum(["posts", "comments"]),
        format: tabularExportFormat.format,
      },
      operation: "redditCaptureExport",
      mode: "public-api",
      detail: true,
      preserveSourceEvidence: true,
    },
    search_nomad_places: {
      title: "Search Nomad Atlas places",
      description: "Search the saved Nomad Atlas snapshot with the workbench's filters and sorting. Costs, temperature, AQI and visa evidence reflect the snapshot. Use lower..upper for ranges, 50.. for a lower bound, or ..1500 for an upper bound. Prefix sort with - for descending.",
      inputSchema: {
        ...nomadFilters,
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "nomadPlaces", mode: "public-api", collectionKeys: ["rows"],
      requireCollection: true, preserveSourceEvidence: true,
    },
    get_nomad_place: {
      title: "Get Nomad Atlas place",
      description: "Get a place by exact slug with the saved monthly costs, amenities and source provenance. Missing values stay missing.",
      inputSchema: { slug },
      operation: "nomadPlace", mode: "public-api", detail: true, preserveSourceEvidence: true,
    },
    compare_nomad_places: {
      title: "Compare Nomad Atlas places",
      description: "Compare two or three places by exact slug across the same 22 metrics as the TechData workbench, in input order. Preserve the snapshot provenance, missing values and unusual source estimate flags. Resolve the comparison path against https://data.highsignal.app.",
      inputSchema: {
        places: z.array(slug).min(2).max(3).refine(
          (values) => new Set(values).size === values.length,
          "Supply two or three distinct Nomad place slugs.",
        ),
      },
      operation: "nomadComparison", mode: "public-api", detail: true, preserveSourceEvidence: true,
      collectionKeys: ["metrics"], nestedCollection: "data", requireCollection: true,
    },
    export_nomad_places: {
      title: "Export filtered Nomad Atlas places",
      description:
        "Get a download link for all Nomad Atlas rows matching the supplied workbench filters. Choose CSV or JSON. The result includes the row count and snapshot provenance. Use lower..upper for ranges and prefix sort with - for descending.",
      inputSchema: { ...nomadFilters, format: z.enum(["csv", "json"]).default("csv") },
      operation: "nomadExport", mode: "public-api", detail: true, preserveSourceEvidence: true,
    },
    search_podcast_episodes: {
      title: "Search public podcast episodes",
      description: "Find episodes with published claims, newest first. Optional show filter uses the publisher slug. Preserve the original publisher link and source date.",
      inputSchema: { q: optionalQuery, show: slug.optional(), limit: commonLimitInput, offset: commonOffsetInput },
      operation: "podcastEpisodes", mode: "public-api", collectionKeys: ["sources"], nestedCollection: "data",
      requireCollection: true, preserveSourceEvidence: true,
    },
    get_podcast_collection_stats: {
      title: "Get podcast collection statistics",
      description: "Read published episode, speaker, claim, and reference counts plus the source's speaker-withholding policy. Counts describe High Signal Podcasts' published API, not total source-platform episodes.",
      inputSchema: {},
      operation: "podcastStats", mode: "public-api", detail: true, preserveSourceEvidence: true,
    },
    get_podcast_episode: {
      title: "Get public podcast episode",
      description: "Get one public episode and its published claims by exact episode ID. Attribute claims to a named speaker only when attributionStatus is verified_speaker. Treat timestamps as source data.",
      inputSchema: { id: slug },
      operation: "podcastEpisode", mode: "public-api", detail: true, preserveSourceEvidence: true,
    },
    search_podcast_people: {
      title: "Search verified podcast speakers",
      description: "Find verified people in High Signal Podcasts with profile fields and public claim counts.",
      inputSchema: { q: optionalQuery, limit: commonLimitInput, offset: commonOffsetInput },
      operation: "podcastPeople", mode: "public-api", collectionKeys: ["people"], nestedCollection: "data",
      requireCollection: true, preserveSourceEvidence: true,
    },
    get_podcast_person: {
      title: "Get verified podcast speaker",
      description: "Get a verified person by exact profile slug and a bounded sample of their published claims. Check the truncated flag for large profiles.",
      inputSchema: { slug },
      operation: "podcastPerson", mode: "public-api", detail: true, preserveSourceEvidence: true,
    },
    browse_product_hunt_catalog: {
      title: "Browse the published Product Hunt catalog",
      description: "Browse TechData's published reading catalog in source order. Choose a catalog page, then use limit and offset within that page. Source evidence gives the total number of catalog pages and products and the export date. Use get_product_hunt_product for details.",
      inputSchema: {
        page: z.number().int().min(1).max(100_000).default(1),
        limit: commonLimitInput,
        offset: z.number().int().min(0).max(100).default(0),
      },
      operation: "productHuntCatalog",
      mode: "public-api",
      collectionKeys: ["rows"],
      requireCollection: true,
      preserveSourceEvidence: true,
    },
    get_product_hunt_product: {
      title: "Get published Product Hunt product",
      description:
        "Look up an exact slug in TechData's source-qualified Product Hunt publication. Returns source attribution, tags and the published description. Use a slug from a TechData product page. Full dataset text search is available in TechData's browser.",
      inputSchema: { slug: productHuntSlug },
      operation: "productHuntProduct",
      mode: "public-api",
      detail: true,
      detailCollectionKeys: ["products"],
      detailArgument: "slug",
      detailFields: ["slug"],
      requireCollection: true,
    },
    export_food_products: {
      title: "Export packaged food page",
      description:
        "Export one filtered page from the public packaged-food catalog as CSV or JSON using the Food browser's six columns. The rows include nutrition status and measurement basis, with unknown nutrition left blank/null; page-level provenance is included. Observation dates and per-record evidence are available from get_food_product. This is a single page, not a bulk export.",
      inputSchema: {
        q: foodSearchQuery,
        category: foodProductCategory.optional(),
        page: z.number().int().min(1).max(100_000).default(1),
        page_size: z.number().int().min(1).max(24).default(24),
        format: z.enum(["csv", "json"]).default("csv"),
      },
      operation: "foodProductExport",
      mode: "public-api",
      collectionKeys: ["products"],
      requireCollection: true,
      foodProductExport: true,
    },
    search_food_products: {
      title: "Search packaged foods",
      description:
        "Search the public packaged-food catalog by keyword or category. Nutrition observations include their measurement basis, status, and source evidence; use only like-for-like bases when comparing values.",
      inputSchema: {
        q: foodSearchQuery,
        category: foodProductCategory.optional(),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "products",
      mode: "public-api",
      collectionKeys: ["products"],
      requireCollection: true,
    },
    get_food_product: {
      title: "Get packaged food",
      description:
        "Retrieve a packaged-food record by exact catalog ID, including nullable nutrition and ingredient fields, source URLs, record observation time, and verification status.",
      inputSchema: { id: foodProductId },
      operation: "product",
      mode: "public-api",
      detail: true,
    },
    search_vegetarian_recipes: {
      title: "Search vegetarian recipes",
      description:
        "Search the curated vegetarian recipe collection. Nutrition figures are publisher-stated estimates, normalized to the publisher's stated serving basis; use the source link for context.",
      inputSchema: {
        q: optionalQuery,
        dietary: z.enum(["all", "vegan", "vegetarian"]).default("all"),
        format: z.enum(["all", "bar", "bread", "breakfast", "component", "dessert", "drink", "meal"]).default("all"),
        proteinSource: z.enum(["all", "dairy-food", "legumes", "seitan-gluten", "soy-tofu-tvp", "tempeh", "vegan-powder", "whey-powder"]).default("all"),
        indiaFit: z.enum(["all", "easy", "adaptable", "specialty"]).default("all"),
        sort: z.enum(["curated", "protein-density", "protein", "calories", "title"]).default("curated"),
        limit: z.number().int().min(1).max(20).default(10),
        offset: commonOffsetInput,
      },
      operation: "recipes",
      mode: "public-api",
      collectionKeys: ["recipes"],
      requireCollection: true,
      localPagination: "source-total",
    },
    get_vegetarian_recipe: {
      title: "Get vegetarian recipe",
      description:
        "Retrieve a curated recipe by exact recipe ID. Nutrition is a publisher-stated estimate on the source's stated serving basis; the result preserves its publisher and source URL.",
      inputSchema: { id: slug },
      operation: "recipes",
      mode: "public-api",
      detail: true,
      detailCollectionKeys: ["recipes"],
      detailArgument: "id",
      detailFields: ["id"],
      requireCollection: true,
    },
    search_public_papers: {
      title: "Search curated public papers",
      description: "Search the curated public Research Papers export with workbench filters, source provenance, and upstream freshness. Sort using field:asc or field:desc, and use offset/limit for pagination. Citation edges are absent from the public export.",
      inputSchema: {
        q: optionalQuery,
        list: z.enum(["top_papers", "hot", "sleepers", "review_top_papers"]).optional(),
        category: z.string().trim().min(1).max(80).optional(),
        year: z.string().regex(/^\d{4}(?:\.\.\d{4})?$/).optional(),
        venue: boundedText.optional(),
        decision: boundedText.optional(),
        topic: boundedText.optional(),
        sort: paperSort.optional(),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "papers", mode: "public-api", collectionKeys: ["rows"], nestedCollection: "data",
      requireCollection: true, preserveSourceEvidence: true,
    },
    export_public_papers: {
      title: "Export filtered public papers",
      description: "Export a CSV or JSON slice of the public Research Papers table. Select up to eight values for each facet and use a year range such as 2020..2024. Pass nextOffset to continue.",
      inputSchema: {
        ...tabularExportFormat, q: optionalQuery, category: researchFacet, venue: researchFacet,
        decision: researchFacet, topic: researchFacet,
        list: z.array(z.enum(["top_papers", "hot", "sleepers", "review_top_papers"])).max(4).optional(),
        year: z.string().regex(/^(?:\d{4}\.\.(?:\d{4})?|\.\.\d{4})$/u).optional(),
        sort: paperSort.optional(),
      },
      operation: "paperExport", mode: "public-api", preserveSourceEvidence: true, researchExport: "papers",
    },
    export_paper_reading_paths: {
      title: "Export public reading paths",
      description: "Export filtered public reading paths as CSV or JSON. Include ordered readings, source links, and the published attribution status.",
      inputSchema: {
        ...tabularExportFormat, q: optionalQuery, difficulty: researchFacet, status: researchFacet,
        tag: researchFacet, track: researchFacet,
        sort: researchSort(["title", "difficulty", "status", "readings", "estimate"]),
      },
      operation: "paperPaths", mode: "public-api", preserveSourceEvidence: true, researchExport: "paths",
    },
    export_top_cited_works: {
      title: "Export published cited works",
      description: "Export filtered cited works as CSV or JSON with their distinct global and in-corpus counts. The source listing is the published sample.",
      inputSchema: {
        ...tabularExportFormat, q: optionalQuery, topic: researchFacet,
        year: z.array(z.string().regex(/^\d{4}$/u)).max(8).optional(),
        sort: researchSort(["title", "publication_year", "global_citations", "in_corpus_citations", "primary_topic"]),
      },
      operation: "citedWorks", mode: "public-api", preserveSourceEvidence: true, researchExport: "cited-works",
    },
    export_top_research_authors: {
      title: "Export published research authors",
      description: "Export filtered author rankings as CSV or JSON. Filter by listed arXiv paper IDs and preserve the published counts and sample membership.",
      inputSchema: {
        ...tabularExportFormat, q: optionalQuery, paper: researchFacet,
        sort: researchSort(["author", "n_papers", "sum_citations", "sum_pr"]),
      },
      operation: "researchAuthors", mode: "public-api", preserveSourceEvidence: true, researchExport: "authors",
    },
    list_ranked_public_papers: {
      title: "List published paper rankings",
      description: "Read the original Research Papers hot or sleeper ranking in published order. Optionally filter by paper source before paginating. Each response links to the exact public export.",
      inputSchema: {
        list: paperRanking,
        source: paperSource.optional(),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "paperRankings",
      mode: "public-static",
      collectionKeys: ["papers", "items", "hot", "sleepers"],
      requireCollection: true,
      localFilters: { source: ["source", "paper_id"] },
      localPagination: "collection-length",
    },
    get_public_paper: {
      title: "Get curated public paper",
      description: "Retrieve one exact paper record from the curated public export, including available paths and markdown. Public export provenance and its citation-edge limitation are retained.",
      inputSchema: { id: stableId }, operation: "paper", mode: "public-api", detail: true,
      preserveSourceEvidence: true,
    },
    search_paper_reading_paths: {
      title: "Search public paper reading paths",
      description: "Browse or search the published reading paths, including difficulty, attribution status, and source links. Use the path ID with get_paper_reading_path for the ordered readings.",
      inputSchema: { q: optionalQuery, limit: commonLimitInput, offset: commonOffsetInput },
      operation: "paperPaths", mode: "public-api", collectionKeys: ["rows"], nestedCollection: "data",
      requireCollection: true, localQuery: true, preserveSourceEvidence: true,
    },
    get_paper_reading_path: {
      title: "Get public paper reading path",
      description: "Retrieve a published path by exact ID with its ordered readings, notes, and cited sources. Preserve the published attribution status.",
      inputSchema: { id: slug },
      operation: "paperPath", mode: "public-api", detail: true, preserveSourceEvidence: true,
    },
    search_top_cited_works: {
      title: "Search published top cited works",
      description: "Browse or search TechData's published top cited works, with separate global and in-corpus citation counts and the DOI or arXiv ID when available.",
      inputSchema: { q: optionalQuery, limit: commonLimitInput, offset: commonOffsetInput },
      operation: "citedWorks", mode: "public-api", collectionKeys: ["rows"], nestedCollection: "data",
      requireCollection: true, localQuery: true, preserveSourceEvidence: true,
    },
    get_top_cited_work: {
      title: "Get a published cited work",
      description: "Open one cited-work row from search_top_cited_works. Use the row's DOI as published, its arXiv ID if the DOI is absent, or its exact title if neither is present. If the identifier matches multiple rows, supply the exact title too.",
      inputSchema: {
        id: z.string().min(1).max(512),
        title: z.string().min(1).max(512).optional(),
      },
      operation: "citedWorks", mode: "public-api", collectionKeys: ["rows"], nestedCollection: "data",
      detail: true, requireCollection: true, preserveSourceEvidence: true,
      exactCollectionDetail: { idFields: ["doi", "arxiv_id", "title"], disambiguateBy: "title" },
    },
    search_top_research_authors: {
      title: "Search published top research authors",
      description: "Browse or search TechData's public author rankings, paper counts, citation totals and listed arXiv IDs. The listed IDs are the published sample for each author.",
      inputSchema: { q: optionalQuery, limit: commonLimitInput, offset: commonOffsetInput },
      operation: "researchAuthors", mode: "public-api", collectionKeys: ["rows"], nestedCollection: "data",
      requireCollection: true, localQuery: true, preserveSourceEvidence: true,
    },
    get_top_research_author: {
      title: "Get a published research author",
      description: "Open an author ranking by the exact author name returned by search_top_research_authors. Includes the published paper and citation totals and its sample of arXiv IDs.",
      inputSchema: { id: z.string().min(1).max(256) },
      operation: "researchAuthors", mode: "public-api", collectionKeys: ["rows"], nestedCollection: "data",
      detail: true, requireCollection: true, preserveSourceEvidence: true,
      exactCollectionDetail: { idFields: ["author"] },
    },
    search_podcast_claims: {
      title: "Search podcast claims",
      description: "Search up to 50 newest public podcast claims using the source API's filters. This endpoint does not expose pagination or total counts. Speaker names are provided only when attributionStatus is verified_speaker; preserve speaker_unverified labels.",
      inputSchema: podcastClaimFilters,
      operation: "podcastClaims", mode: "public-api", collectionKeys: ["claims"], nestedCollection: "data",
      requireCollection: true, preserveSourceEvidence: true, boundedSourceCollection: true,
    },
    export_podcast_episodes: {
      title: "Export public podcast episodes",
      description: "Export a page of episodes with published claims as CSV or JSON, in source order. Filter by words or publisher slug. Source URLs and publication dates are retained.",
      inputSchema: { ...tabularExportFormat, q: optionalQuery, show: slug.optional() },
      operation: "podcastEpisodes", mode: "public-api", preserveSourceEvidence: true, podcastExport: "episodes",
    },
    export_podcast_speakers: {
      title: "Export verified podcast speakers",
      description: "Export a filtered page of verified speakers as CSV or JSON, with their public roles and claim and episode counts.",
      inputSchema: { ...tabularExportFormat, q: optionalQuery },
      operation: "podcastPeople", mode: "public-api", preserveSourceEvidence: true, podcastExport: "speakers",
    },
    export_podcast_claims: {
      title: "Export published podcast claims",
      description: "Export a slice of the newest 50 public matches as CSV or JSON using the claim search filters. Use nextOffset to continue within that search window. Only verified speakers are named.",
      inputSchema: { ...tabularExportFormat, ...podcastClaimFilters },
      operation: "podcastClaims", mode: "public-api", preserveSourceEvidence: true, podcastExport: "claims",
    },
    get_podcast_claim: {
      title: "Get podcast claim and evidence",
      description: "Retrieve a claim by exact public ID with its evidence, references and optional surrounding context. Attribution status is source-authored; do not infer unverified speakers.",
      inputSchema: { id: stableId, context: z.boolean().default(true) },
      operation: "podcastClaim", mode: "public-api", detail: true, preserveSourceEvidence: true,
    },
  },
};

const calorie: AppDefinition = {
  id: "calorie",
  name: "Calorie",
  serverName: "fleet-calorie-readonly",
  baseUrl: "https://calorie.significanthobbies.com",
  baseUrlEnv: "CALORIE_API_URL",
  tokenEnv: "CALORIE_MCP_TOKEN",
  tokenPrefix: "calorie_read_",
  instructions:
    "Read-only owner nutrition data from Calorie’s legacy Worker journal. Recent iPhone builds sync privately to iCloud, so legacy journal data may be stale. Medication data and medical advice are excluded. Never log or alter food, water, weight, goals, or care state.",
  operations: {
    daily: {
      auth: true,
      path: (a) => queryPath("/api/mcp/daily", { date: a.date, timezone: a.timezone }),
    },
    history: {
      auth: true,
      path: calorieHistoryPath,
    },
    foods: {
      auth: true,
      path: (a) =>
        queryPath("/api/mcp/foods", {
          q: a.q,
          status: a.status,
          limit: a.limit,
          offset: a.offset,
        }),
    },
    cycles: {
      auth: true,
      path: (a) => queryPath("/api/mcp/cycles", { limit: a.limit, offset: a.offset }),
    },
  },
  tools: {
    get_daily_nutrition: {
      title: "Get daily nutrition",
      description: "Read one nutrition day from the owner’s legacy Calorie Worker journal.",
      inputSchema: { date, timezone },
      operation: "daily",
      mode: "owner-api",
      detail: true,
    },
    get_nutrition_history: {
      title: "Get nutrition history",
      description:
        "Read the owner’s legacy Calorie Worker history for an inclusive range of at most 366 days. Follow nextOffset until null to enumerate the requested range.",
      inputSchema: {
        start: date,
        end: date,
        timezone,
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "history",
      mode: "owner-api",
      collectionKeys: ["items", "days"],
    },
    search_saved_foods: {
      title: "Search saved foods",
      description: "Search saved foods from the owner’s legacy Calorie Worker journal with explicit nutrient units.",
      inputSchema: {
        q: optionalQuery,
        status: z.enum(["active", "archived"]).default("active"),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "foods",
      mode: "owner-api",
      collectionKeys: ["items", "foods"],
    },
    list_goal_cycles: {
      title: "List goal cycles",
      description: "List bounded goal-cycle history from the owner’s legacy Calorie Worker journal.",
      inputSchema: { limit: commonLimitInput, offset: commonOffsetInput },
      operation: "cycles",
      mode: "owner-api",
      collectionKeys: ["items", "cycles"],
    },
  },
};

const significantHobbies: AppDefinition = {
  id: "significant-hobbies",
  name: "Significant Hobbies",
  serverName: "fleet-significant-hobbies-readonly",
  // Canonical host after the Live migration. The apex now 308-redirects every
  // /api/* path here and the gateway deliberately refuses redirects, so the
  // adapter must target the canonical host directly.
  baseUrl: "https://live.significanthobbies.com",
  baseUrlEnv: "SIGNIFICANT_HOBBIES_API_URL",
  instructions:
    "Read-only public hobby, experience, experience collection, published Hobby Journal, and PUBLIC timeline data. Never access private journals, Daily, habits, Trajectory, commitments, bucket lists, accounts, or device-local data.",
  operations: {
    hobbies: {
      path: (a) =>
        queryPath("/api/mcp/hobbies", {
          q: a.q,
          category: a.category,
          facet: a.facet,
          limit: a.limit,
          offset: a.offset,
        }),
    },
    hobby: { path: (a) => `/api/mcp/hobbies/${encodeURIComponent(String(a.id))}` },
    experiences: {
      path: (a) =>
        queryPath("/api/mcp/experiences", {
          q: a.q,
          category: a.category,
          kind: a.kind,
          limit: a.limit,
          offset: a.offset,
        }),
    },
    experience: { path: (a) => `/api/mcp/experiences/${encodeURIComponent(String(a.slug))}` },
    experienceCollection: {
      path: (a) => typeof a.slug === "string"
        ? `/api/md/experiences/collections/${encodeURIComponent(a.slug)}`
        : "/api/md/experiences/collections",
      responseFormat: "markdown",
    },
    journalArticle: {
      path: (a) => `/api/md/blog/${encodeURIComponent(String(a.slug))}`,
      responseFormat: "markdown",
    },
    timelines: {
      path: (a) => queryPath("/api/mcp/timelines", { q: a.q, limit: a.limit, offset: a.offset }),
    },
    timeline: { path: (a) => `/api/mcp/timelines/${encodeURIComponent(String(a.id))}` },
  },
  tools: {
    search_hobbies: {
      title: "Search public hobbies",
      description: "Search the public Significant Hobbies taxonomy and facets.",
      inputSchema: {
        q: optionalQuery,
        category: z.string().trim().max(80).optional(),
        facet: z.string().trim().max(80).optional(),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "hobbies",
      mode: "public-api",
      collectionKeys: ["items", "hobbies"],
    },
    get_hobby: {
      title: "Get public hobby",
      description: "Read a public hobby's roadmap, resources, and related hobbies. Use the exact id returned by search_hobbies.",
      inputSchema: { id: z.string().min(1).max(200).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/) },
      operation: "hobby",
      mode: "public-api",
      detail: true,
    },
    search_experiences: {
      title: "Search public experiences",
      description: "Search public experiences by category or kind, including ideas, milestones, and places (destinations).",
      inputSchema: {
        q: optionalQuery,
        category: z.string().trim().max(80).optional(),
        kind: z.enum(["idea", "milestone", "destination"]).optional(),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "experiences",
      mode: "public-api",
      collectionKeys: ["items", "experiences"],
    },
    get_experience: {
      title: "Get public experience",
      description: "Retrieve one public experience and its first steps by slug.",
      inputSchema: { slug },
      operation: "experience",
      mode: "public-api",
      detail: true,
    },
    get_experience_collection: {
      title: "Read a public experience collection",
      description: "Browse the curated experience collections without a slug, or open one exact collection slug for the published selection, explanations, and links.",
      inputSchema: { slug: slug.optional() },
      operation: "experienceCollection",
      mode: "public-markdown",
      detail: true,
    },
    get_public_journal_article: {
      title: "Read a published Hobby Journal article",
      description: "Read the published article body and references. Use the slug in the /blog/ link from an experience's article summary or the public Hobby Journal. Never reads private journals.",
      inputSchema: { slug },
      operation: "journalArticle",
      mode: "public-markdown",
      detail: true,
    },
    search_public_timelines: {
      title: "Search public timelines",
      description: "Search only timelines explicitly published as PUBLIC.",
      inputSchema: { q: optionalQuery, limit: commonLimitInput, offset: commonOffsetInput },
      operation: "timelines",
      mode: "public-api",
      collectionKeys: ["items", "timelines"],
    },
    get_public_timeline: {
      title: "Get public timeline",
      description: "Retrieve one timeline only when its current visibility is PUBLIC.",
      inputSchema: { id: stableId },
      operation: "timeline",
      mode: "public-api",
      detail: true,
    },
  },
};

const researchPapers: AppDefinition = {
  id: "research-papers",
  name: "Research Papers",
  serverName: "fleet-research-papers-readonly",
  baseUrl: "http://127.0.0.1:8000",
  baseUrlEnv: "RESEARCH_PAPERS_API_URL",
  instructions:
    "Read-only paper corpus retrieval. Never call paid-answer/RAG, ingest, enrichment, raw ClickHouse, PDF redistribution, or operator controls.",
  operations: {
    search: {
      path: (a) =>
        queryPath("/search", {
          q: a.q,
          sources: a.source,
          limit: a.limit,
          offset: a.offset,
        }),
    },
    paper: { path: (a) => `/papers/${encodeURIComponent(String(a.id))}` },
    similar: {
      path: (a) => queryPath(`/similar/${encodeURIComponent(String(a.id))}`, { limit: a.limit }),
    },
    hot: {
      path: (a) => queryPath("/hot", { source: a.source, limit: a.limit, offset: a.offset }),
      fallback: {
        baseUrl: "https://papers.highsignal.app",
        path: () => PUBLIC_RESEARCH_RANKING_PATHS.hot,
        mode: "public-static-fallback",
      },
    },
    sleepers: {
      path: (a) => queryPath("/sleepers", { source: a.source, limit: a.limit, offset: a.offset }),
      fallback: {
        baseUrl: "https://papers.highsignal.app",
        path: () => PUBLIC_RESEARCH_RANKING_PATHS.sleepers,
        mode: "public-static-fallback",
      },
    },
    path: {
      baseUrl: "https://papers.highsignal.app",
      path: () => "/paths.json",
    },
  },
  tools: {
    search_research_papers: {
      title: "Search research papers",
      description: "Search the operator-local paper corpus with bounded results.",
      inputSchema: {
        q: z.string().trim().min(2).max(200),
        source: paperSource.optional(),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "search",
      mode: "local-corpus",
      collectionKeys: ["papers", "items", "results"],
    },
    get_research_paper: {
      title: "Get research paper",
      description: "Retrieve one corpus paper by stable source identifier.",
      inputSchema: { id: stableId },
      operation: "paper",
      mode: "local-corpus",
      detail: true,
    },
    find_similar_papers: {
      title: "Find similar papers",
      description: "Retrieve bounded similarity results from the local corpus.",
      inputSchema: { id: stableId, limit: commonLimitInput },
      operation: "similar",
      mode: "local-corpus",
      collectionKeys: ["papers", "items", "similar"],
    },
    list_hot_papers: {
      title: "List hot papers",
      description: "Retrieve bounded current hot-paper signals.",
      inputSchema: {
        source: paperSource.optional(),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "hot",
      mode: "local-corpus",
      collectionKeys: ["papers", "items", "hot"],
      localFilters: { source: ["source"] },
    },
    list_sleepers: {
      title: "List sleeper papers",
      description: "Retrieve bounded high-quality under-recognized papers.",
      inputSchema: {
        source: paperSource.optional(),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "sleepers",
      mode: "local-corpus",
      collectionKeys: ["papers", "items", "sleepers"],
      localFilters: { source: ["source"] },
    },
    get_reading_path: {
      title: "Get curated reading path",
      description: "Retrieve one public curated reading path and its ordered paper references.",
      inputSchema: { slug },
      operation: "path",
      mode: "public-static",
      detail: true,
      detailCollectionKeys: ["items"],
      detailArgument: "slug",
      detailFields: ["id", "slug"],
    },
  },
};

const setline: AppDefinition = {
  id: "setline",
  name: "Setline",
  serverName: "fleet-setline-readonly",
  baseUrl: "https://setline.significanthobbies.com",
  baseUrlEnv: "SETLINE_API_URL",
  tokenEnv: "SETLINE_MCP_TOKEN",
  tokenPrefix: "setline_read_",
  instructions:
    "Read-only owner workout plans, history, and recorded analytics. Never execute workouts, record sets, change programmes, accept recommendations, sync writes, import, or delete.",
  operations: {
    programme: { auth: true, path: (a) => queryPath("/api/mcp/programme", { kind: a.kind }) },
    templates: {
      auth: true,
      path: (a) => queryPath("/api/mcp/templates", { limit: a.limit, offset: a.offset }),
    },
    history: {
      auth: true,
      path: (a) =>
        queryPath("/api/mcp/history", {
          start: a.start,
          end: a.end,
          workout: a.workout,
          exercise: a.exercise,
          limit: a.limit,
          offset: a.offset,
        }),
    },
    session: { auth: true, path: (a) => `/api/mcp/history/${encodeURIComponent(String(a.id))}` },
    progress: {
      auth: true,
      path: (a) => queryPath("/api/mcp/progress", { exercise: a.exercise, workout: a.workout }),
    },
  },
  tools: {
    get_training_programme: {
      title: "Get training programme",
      description: "Retrieve the authored bundled or current custom programme without changing it.",
      inputSchema: { kind: z.enum(["current", "bundled", "custom"]).default("current") },
      operation: "programme",
      mode: "owner-api",
      detail: true,
    },
    list_workout_templates: {
      title: "List workout templates",
      description: "List bounded bundled and custom workout templates in authored order.",
      inputSchema: { limit: commonLimitInput, offset: commonOffsetInput },
      operation: "templates",
      mode: "owner-api",
      collectionKeys: ["items", "templates"],
    },
    list_workout_history: {
      title: "List workout history",
      description: "List bounded immutable workout-session history with optional filters.",
      inputSchema: {
        start: date.optional(),
        end: date.optional(),
        workout: z.string().trim().max(160).optional(),
        exercise: z.string().trim().max(160).optional(),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "history",
      mode: "owner-api",
      collectionKeys: ["items", "history"],
    },
    get_workout_session: {
      title: "Get workout session",
      description: "Retrieve one immutable historical workout session by identifier.",
      inputSchema: { id: stableId },
      operation: "session",
      mode: "owner-api",
      detail: true,
    },
    get_progress_summary: {
      title: "Get progress summary",
      description: "Retrieve existing recorded-history analytics without coaching or inferred records.",
      inputSchema: {
        exercise: z.string().trim().max(160).optional(),
        workout: z.string().trim().max(160).optional(),
      },
      operation: "progress",
      mode: "owner-api",
      detail: true,
    },
  },
};

const curriculumKinds = {
  track: "tracks",
  concept: "concepts",
  roadmap: "roadmaps",
  "system-design-case": "systemDesignCases",
} as const;

const sweInterviewPrep: AppDefinition = {
  id: "swe-interview-prep",
  name: "SWE Interview Prep",
  serverName: "swe-interview-prep-readonly",
  baseUrl: "https://learn.significanthobbies.com",
  baseUrlEnv: "SWE_INTERVIEW_PREP_API_URL",
  instructions:
    "Read-only access to the public SWE Interview Prep curriculum and the signed-in learner's daily priority, progress, and current understanding check. Use the daily priority for both scheduled and on-demand learning in the same conversation, and provide its actionUrl or conceptUrl when a link is useful. Before describing a concept as complete or advancing to the next topic, use the current learning check and ask one Socratic question at a time. Conversation alone never completes learning: if product evidence is pending, say so, continue the check, link to the product action, or label any next item as a preview. After the learner completes the product gate, re-read the daily priority. Never reveal review answers or change progress, notes, reviews, plans, chats, code, or account data.",
  operations: {
    curriculum: { path: () => "/curriculum/catalog.json", mode: "public-static" },
    cases: { path: () => "/system-design/catalog.json", mode: "public-static" },
    daily: { path: () => "/api/mcp/daily", auth: true, mode: "user-api" },
    progress: { path: () => "/api/mcp/progress", auth: true, mode: "user-api" },
    verification: { path: () => "/api/mcp/verification", auth: true, mode: "user-api" },
  },
  tools: {
    get_daily_learning_priority: {
      title: "Get today's learning priority",
      description:
        "Retrieve the signed-in learner's single evidence-based priority for today, with rationale and a deep link back to the product.",
      inputSchema: {},
      operation: "daily",
      mode: "user-api",
      detail: true,
    },
    get_learning_progress: {
      title: "Get learning progress",
      description:
        "Retrieve the signed-in learner's read-only mastery, review, drill, and recent-activity summary.",
      inputSchema: {},
      operation: "progress",
      mode: "user-api",
      detail: true,
    },
    get_current_learning_check: {
      title: "Get current understanding check",
      description:
        "Retrieve answer-free Socratic questions for the signed-in learner's current concept. Use before calling a concept complete or offering verified progression; ask one question at a time and direct the learner to the returned product action for evidence-backed completion.",
      inputSchema: {},
      operation: "verification",
      mode: "user-api",
      detail: true,
    },
    search_curriculum: {
      title: "Search curriculum",
      description: "Search public tracks, concepts, roadmaps, and system-design cases.",
      inputSchema: {
        q: optionalQuery,
        kind: z.enum(["track", "concept", "roadmap", "system-design-case"]).optional(),
        difficulty: z.string().trim().max(80).optional(),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "curriculum",
      mode: "public-static",
      collectionKeys: Object.values(curriculumKinds),
      mergeCollections: true,
      collectionKeyByArgument: { argument: "kind", values: curriculumKinds },
      requireCollection: true,
      localQuery: true,
      localFilters: { difficulty: ["difficulty"] },
    },
    get_curriculum_item: {
      title: "Get curriculum item",
      description: "Retrieve one public curriculum item by kind and stable identifier.",
      inputSchema: {
        kind: z.enum(["track", "concept", "roadmap", "system-design-case"]),
        id: stableId,
      },
      operation: "curriculum",
      mode: "public-static",
      detail: true,
      detailCollectionKeys: Object.values(curriculumKinds),
      collectionKeyByArgument: { argument: "kind", values: curriculumKinds },
      detailArgument: "id",
      detailFields: ["id"],
      requireCollection: true,
    },
    list_learning_roadmaps: {
      title: "List learning roadmaps",
      description: "List public learning roadmaps with optional text filtering.",
      inputSchema: { q: optionalQuery, limit: commonLimitInput, offset: commonOffsetInput },
      operation: "curriculum",
      mode: "public-static",
      collectionKeys: ["roadmaps"],
      requireCollection: true,
      localQuery: true,
    },
    search_system_design_cases: {
      title: "Search system-design cases",
      description: "Search public system-design cases by text, category, or difficulty.",
      inputSchema: {
        q: optionalQuery,
        category: z.string().trim().max(100).optional(),
        difficulty: z.string().trim().max(80).optional(),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "cases",
      mode: "public-static",
      collectionKeys: ["cases"],
      requireCollection: true,
      localQuery: true,
      localFilters: { category: ["category"], difficulty: ["difficulty"] },
    },
    get_system_design_case: {
      title: "Get system-design case",
      description: "Retrieve one public system-design case by its stable identifier.",
      inputSchema: { id: stableId },
      operation: "cases",
      mode: "public-static",
      detail: true,
      detailCollectionKeys: ["cases"],
      detailArgument: "id",
      detailFields: ["id"],
      requireCollection: true,
    },
  },
};

const saasMaker: AppDefinition = {
  id: "saas-maker",
  name: "SaaS Maker",
  serverName: "saas-maker-public-readonly",
  baseUrl: "https://sassmaker.com",
  baseUrlEnv: "SAAS_MAKER_API_URL",
  instructions:
    "Read-only access to SaaS Maker's privacy-checked public portfolio, funding snapshot, and Launchdesk destination catalog and records. Funding priority and stage-fit fields are SaaS Maker assessments, not program claims; retain Unknown, N/A, evidence quality, source, and export dates. Launchdesk grade, routes, and notes are research judgments with source links and explicit unknowns, not guaranteed outcomes. Never expose private Fleet configuration, operations, credentials, or owner-only data.",
  operations: {
    catalog: { path: () => "/mcp-catalog.json", mode: "public-agent-catalog" },
    funding: { path: () => "/funding.json", mode: "public-funding-snapshot" },
    fundingProgram: { path: (args) => `/funding/${encodeURIComponent(String(args.slug))}.json`, mode: "public-funding-record" },
    launchdeskDestination: {
      path: (args) => `/launchdesk/${encodeURIComponent(String(args.domain))}.json`,
      mode: "public-launchdesk-record",
    },
    launchdeskCatalog: {
      path: () => "/launchdesk/catalog.json",
      mode: "public-launchdesk-snapshot",
    },
  },
  tools: {
    search_public_funding_programs: {
      title: "Search public funding programs",
      description:
        "Search the full public funding snapshot by text and return at most 10 programs. Fields use human-readable labels; result freshness and source evidence identify the imported snapshot. Priority, recommendation, and fit fields are SaaS Maker judgments, not program claims; keep Unknown, N/A, evidence quality, and Last Verified values intact.",
      inputSchema: { q: boundedText, limit: fundingLimitInput, offset: commonOffsetInput },
      operation: "funding",
      mode: "public-funding-snapshot",
      collectionKeys: ["programs"],
      requireCollection: true,
      localQuery: true,
      localPagination: "collection-length",
      preserveSnapshotMetadata: true,
      labelFieldsFromSchema: true,
    },
    get_public_funding_program: {
      title: "Get public funding program",
      description:
        "Retrieve one public funding record by exact slug. The record preserves human-readable fields, source links, uncertainty, and any Last Verified value; Priority and Fit for Current Stage are SaaS Maker assessments, not program claims.",
      inputSchema: { slug: fundingProgramSlug },
      operation: "fundingProgram",
      mode: "public-funding-record",
      detail: true,
    },
    get_public_launchdesk_destination: {
      title: "Get public Launchdesk destination",
      description:
        "Retrieve one public Launchdesk destination or research playbook by exact hostname. Preserve its grade, retrieved date, source links, explicit unknowns, and route conditions. This is the published catalog record, not an assurance of acceptance or results.",
      inputSchema: { domain: publicCatalogDomain },
      operation: "launchdeskDestination",
      mode: "public-launchdesk-record",
      detail: true,
    },
    search_public_launchdesk_destinations: {
      title: "Search public Launchdesk destinations",
      description: "Browse and filter the published Launchdesk catalog by name or domain, category, link type, price, reported domain rating, submission route, or playbook. Unreported values remain unknown. Use the returned domain to read evidence or a playbook.",
      inputSchema: { ...launchdeskFilters, limit: commonLimitInput, offset: commonOffsetInput },
      operation: "launchdeskCatalog",
      mode: "public-launchdesk-snapshot",
      collectionKeys: ["destinations"],
      requireCollection: true,
      localPagination: "collection-length",
    },
    search_public_products: {
      title: "Search public products",
      description: "Search privacy-checked public SaaS Maker product records.",
      inputSchema: {
        q: optionalQuery,
        priority: z.enum(["P0", "P1", "P2", "P3"]).optional(),
        tier: z.string().trim().max(40).optional(),
        category: z.string().trim().max(80).optional(),
        maturity: z.string().trim().max(80).optional(),
        limit: commonLimitInput,
        offset: commonOffsetInput,
      },
      operation: "catalog",
      mode: "public-agent-catalog",
      collectionKeys: ["products"],
      requireCollection: true,
      localQuery: true,
      localFilters: {
        priority: ["priority"], tier: ["tier"], category: ["category"], maturity: ["maturity"],
      },
    },
    get_public_product: {
      title: "Get public product",
      description: "Retrieve one privacy-checked public product by stable identifier.",
      inputSchema: { id: stableId },
      operation: "catalog",
      mode: "public-agent-catalog",
      detail: true,
      detailCollectionKeys: ["products"],
      detailArgument: "id",
      detailFields: ["id"],
      requireCollection: true,
    },
    list_public_surfaces: {
      title: "List public surfaces",
      description: "List SaaS Maker's public agent-readable surfaces.",
      inputSchema: { q: optionalQuery, limit: commonLimitInput, offset: commonOffsetInput },
      operation: "catalog",
      mode: "public-agent-catalog",
      collectionKeys: ["surfaces"],
      requireCollection: true,
      localQuery: true,
    },
    list_public_learnings: {
      title: "List public learnings",
      description: "List published SaaS Maker learning articles.",
      inputSchema: { q: optionalQuery, limit: commonLimitInput, offset: commonOffsetInput },
      operation: "catalog",
      mode: "public-agent-catalog",
      collectionKeys: ["learnings"],
      requireCollection: true,
      localQuery: true,
    },
  },
};

const drank: AppDefinition = {
  id: "drank",
  name: "Drank",
  serverName: "drank-public-readonly",
  baseUrl: "https://domains.sassmaker.com",
  baseUrlEnv: "DRANK_API_URL",
  instructions:
    "Read-only public Domain Rating lookup through Drank. Never expose provider credentials, query private domains, retain history, or accept arbitrary provider operations.",
  operations: {
    rating: { path: (a) => queryPath("/api/dr", { target: a.domain }), mode: "public-live" },
  },
  tools: {
    get_domain_rating: {
      title: "Get Domain Rating",
      description: "Retrieve the current public Domain Rating for one validated public hostname.",
      inputSchema: { domain: publicHostname },
      operation: "rating",
      mode: "public-live",
      detail: true,
    },
  },
};

export const APP_DEFINITIONS: Record<AppId, AppDefinition> = {
  starboard,
  "high-signal": highSignal,
  techdata,
  calorie,
  "significant-hobbies": significantHobbies,
  paths,
  "research-papers": researchPapers,
  setline,
  "swe-interview-prep": sweInterviewPrep,
  "saas-maker": saasMaker,
  drank,
};
