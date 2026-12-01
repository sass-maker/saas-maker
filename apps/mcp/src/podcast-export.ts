import { MAX_COLLECTION_LIMIT, MAX_TEXT_LENGTH, type ToolResult } from "./contracts.js";
import { ConnectionError } from "./errors.js";
import { asRecord } from "./sanitize.js";
import { toCSV, toJSON, type ExportColumn } from "./tabular-export.js";

export type PodcastExport = "episodes" | "speakers" | "claims";

type Row = Record<string, unknown>;
type Cell = string | number | null;

function record(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

function cell(row: Row, field: string): Cell {
  const value = row[field];
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  throw new ConnectionError("invalid_upstream_response", "A podcast export field has an invalid value.");
}

function columns(fields: readonly string[]): ExportColumn<Row>[] {
  return fields.map((id) => ({ id, value: (row) => cell(row, id) }));
}

const episodeColumns = columns([
  "id", "publishedAt", "showName", "title", "claimCount", "peopleCount", "transcriptKind", "sourceUrl",
]);
const speakerColumns = columns(["slug", "name", "title", "org", "claimCount", "sourceCount"]);
const claimColumns = [
  ...columns(["id", "saidOn"]),
  { id: "speaker", value: (row: Row) => row.attributionStatus === "verified_speaker"
    ? cell(row, "personName") || "unverified speaker"
    : "unverified speaker" },
  { id: "personSlug", value: (row: Row) => row.attributionStatus === "verified_speaker"
    ? cell(row, "personSlug")
    : null },
  ...columns([
    "attributionStatus", "claimType", "assertion", "quote", "showName", "episodeTitle",
    "episodeId", "timestampS", "deepLinkUrl", "sourceUrl", "transcriptKind",
  ]),
];

const datasets = {
  episodes: { key: "sources", id: "id", columns: episodeColumns },
  speakers: { key: "people", id: "slug", columns: speakerColumns },
  claims: { key: "claims", id: "id", columns: claimColumns },
};

export function buildPodcastExport(options: {
  dataset: PodcastExport;
  payload: unknown;
  args: Row;
  sourceUrl: string;
  generatedAt: string;
}): Pick<ToolResult, "item" | "total" | "nextOffset" | "hasMore" | "truncated"> {
  const { dataset, payload, args, sourceUrl, generatedAt } = options;
  const { key, id, columns: exportColumns } = datasets[dataset];
  const envelope = record(payload);
  const data = record(envelope?.data);
  const provenance = record(envelope?.provenance);
  const records = data?.[key];
  const offset = Number(args.offset);
  const limit = Number(args.limit);
  const isClaimWindow = dataset === "claims";

  if (!Array.isArray(records) || records.length > (isClaimWindow ? MAX_COLLECTION_LIMIT : limit)
    || !provenance || typeof provenance.source !== "string" || typeof provenance.sourceUrl !== "string"
    || typeof provenance.viaUrl !== "string" || typeof provenance.fetchedAt !== "string") {
    throw new ConnectionError("invalid_upstream_response", "Podcast export rows or their source evidence are missing.");
  }
  if (records.some((value) => {
    const row = record(value);
    return !row || typeof row[id] !== "string" || !row[id];
  })) {
    throw new ConnectionError("invalid_upstream_response", "A podcast export row is missing its public identifier.");
  }

  const total = isClaimWindow ? records.length : data?.total;
  if (typeof total !== "number" || !Number.isInteger(total) || total < 0
    || (!isClaimWindow && records.length > 0 && offset + records.length > total)) {
    throw new ConnectionError("invalid_upstream_response", "Podcast export pagination is invalid.");
  }

  const rows = isClaimWindow ? records.slice(offset, offset + limit) : records;
  if (rows.length === 0) {
    throw new ConnectionError("not_found", "No podcast records match the requested slice.");
  }

  const format = args.format === "json" ? "json" : "csv";
  const meta = {
    collection: "podcasts",
    dataset,
    source: provenance.source,
    sourceUrl: provenance.sourceUrl,
    via: cell(provenance, "via") ?? "public API",
    viaUrl: provenance.viaUrl,
    collectedAt: cell(provenance, "collectedAt"),
    fetchedAt: provenance.fetchedAt,
    note: cell(provenance, "note"),
    apiUrl: sourceUrl,
    exportedAt: generatedAt,
    offset,
    rowCount: rows.length,
    ...(isClaimWindow ? { availableInSearchWindow: total, searchWindowLimit: MAX_COLLECTION_LIMIT } : { total }),
  };
  const render = (page: Row[]) => format === "csv" ? toCSV(page, exportColumns) : toJSON(page, exportColumns, meta);
  let page = rows;
  let content = render(page);
  while (content.length > MAX_TEXT_LENGTH && page.length > 1) {
    page = page.slice(0, Math.ceil(page.length / 2));
    meta.rowCount = page.length;
    content = render(page);
  }
  if (content.length > MAX_TEXT_LENGTH) {
    throw new ConnectionError("invalid_upstream_response", "A single podcast record exceeds the tool text bound.");
  }
  const nextOffset = offset + page.length;
  const hasMore = nextOffset < total;
  return {
    item: asRecord({
      format,
      filename: `podcast-${dataset}-offset-${offset}-${generatedAt.slice(0, 10)}.${format}`,
      offset,
      rowCount: page.length,
      content,
      ...(format === "csv" ? { meta } : {}),
    }),
    ...(isClaimWindow ? {} : { total }),
    nextOffset: hasMore ? nextOffset : null,
    hasMore,
    truncated: page.length < rows.length,
  };
}
