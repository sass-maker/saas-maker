import { ConnectionError } from "./errors.js";
import { asRecord } from "./sanitize.js";
import { renderTabularPage, type ExportColumn } from "./tabular-export.js";
import type { ToolResult } from "./contracts.js";

export type ResearchExport = "papers" | "paths" | "cited-works" | "authors";
type Row = Record<string, unknown>;

const paperFacets = ["list", "category", "venue", "decision", "topic"] as const;

export function researchPaperExportPath(args: Row): string {
  const params = new URLSearchParams();
  for (const field of ["q", "year", "sort", "limit", "offset"]) {
    if (args[field] !== undefined) params.set(field, String(args[field]));
  }
  for (const field of paperFacets) {
    const selected = args[field];
    if (Array.isArray(selected)) {
      for (const value of selected) params.append(field, String(value));
    }
  }
  return `/api/papers/papers?${params}`;
}

function record(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function normalize(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

const paperFields = [
  "id", "arxiv_id", "paper_id", "title", "authors", "year", "primary_category", "submitted_date",
  "citation_count", "cites_per_year", "in_corpus_degree", "pagerank_score", "katz_score", "topic_tags",
  "top_keywords", "avg_rating", "avg_confidence", "n_reviews", "venue", "decision", "hotness", "n_urls",
  "lists", "published",
];

const localTables = {
  paths: {
    fields: ["id", "title", "subtitle", "audience", "estimate", "status", "difficulty", "outcome",
      "sourceNote", "trustNote", "tags", "tracks", "sourceUrls", "papers"],
    facets: { difficulty: "difficulty", status: "status", tag: "tags", track: "tracks" },
    sort: "title:asc",
    search: (row: Row) => [
      row.title, row.subtitle, row.audience, ...list(row.tags),
      ...list(row.papers).map((paper) => record(paper)?.title),
    ],
  },
  "cited-works": {
    fields: ["title", "global_citations", "in_corpus_citations", "arxiv_id", "doi", "publication_year", "primary_topic"],
    facets: { topic: "primary_topic", year: "publication_year" },
    sort: "title:asc",
    search: (row: Row) => [row.title, row.primary_topic, row.doi],
  },
  authors: {
    fields: ["author", "n_papers", "sum_citations", "sum_pr", "top_arxiv_ids"],
    facets: { paper: "top_arxiv_ids" },
    sort: "author:asc",
    search: (row: Row) => [row.author, ...list(row.top_arxiv_ids)],
  },
};

function filterAndSort(rows: Row[], dataset: Exclude<ResearchExport, "papers">, args: Row): Row[] {
  const table = localTables[dataset];
  const terms = typeof args.q === "string" ? normalize(args.q).split(/\s+/u).filter(Boolean) : [];
  const facets = Object.entries(table.facets).filter(([key]) => Array.isArray(args[key]));
  const [sort = "title", direction] = String(args.sort ?? table.sort).split(":");
  const value = (row: Row) => dataset === "paths" && sort === "readings" ? list(row.papers).length : row[sort];
  return rows.filter((row) => {
    if (terms.length) {
      const text = normalize(table.search(row).join(" "));
      if (!terms.every((term) => text.includes(term))) return false;
    }
    return facets.every(([key, field]) => {
      const selected = list(args[key]);
      if (selected.length === 0) return true;
      const actual = row[field];
      const values = Array.isArray(actual) ? actual : actual == null ? [] : [String(actual)];
      return values.some((item) => selected.includes(item));
    });
  }).sort((left, right) => {
    const a = value(left), b = value(right);
    if (a == null || b == null) return Number(a == null) - Number(b == null);
    const order = typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b));
    return direction === "desc" ? -order : order;
  });
}

function year(row: Row): unknown {
  return row.year ?? (typeof row.submitted_date === "string" ? Number(row.submitted_date.slice(0, 4)) : null);
}

const sourceFields = ["source", "sourceUrl", "via", "viaUrl", "collectedAt", "fetchedAt"] as const;

export function buildResearchExport(options: {
  dataset: ResearchExport;
  payload: unknown;
  args: Row;
  sourceUrl: string;
  generatedAt: string;
}): Pick<ToolResult, "item" | "total" | "hasMore" | "nextOffset" | "truncated"> {
  const { dataset, payload, args, sourceUrl, generatedAt } = options;
  const envelope = record(payload);
  const data = record(envelope?.data);
  const provenance = record(envelope?.provenance);
  const records = data?.rows;
  const offset = Number(args.offset), limit = Number(args.limit);
  const serverPage = dataset === "papers";
  if (!Array.isArray(records) || (serverPage && records.length > limit)
    || records.some((row) => !record(row))
    || !provenance || typeof provenance.source !== "string" || typeof provenance.sourceUrl !== "string"
    || typeof provenance.viaUrl !== "string"
    || typeof provenance.fetchedAt !== "string") {
    throw new ConnectionError("invalid_upstream_response", "Research export rows or their source evidence are missing.");
  }
  const missing = list(envelope?.missing).filter((entry) => typeof entry === "string");
  if (records.length === 0 && missing.length > 0) {
    throw new ConnectionError("upstream_unavailable", "The data needed for this research export is unavailable.");
  }
  const filtered = serverPage ? records : filterAndSort(records, dataset, args);
  const total = serverPage ? data?.total : filtered.length;
  if (typeof total !== "number" || !Number.isInteger(total) || total < 0
    || (serverPage && records.length > 0 && offset + records.length > total)) {
    throw new ConnectionError("invalid_upstream_response", "Research export pagination is invalid.");
  }
  const rows = serverPage ? filtered : filtered.slice(offset, offset + limit);
  if (rows.length === 0) throw new ConnectionError("not_found", "No research records match the requested slice.");

  const fields = serverPage ? paperFields : localTables[dataset].fields;
  const columns: ExportColumn<Row>[] = fields.map((id) => ({
    id, value: (row) => serverPage && id === "year" ? year(row) : row[id],
  }));
  const source = Object.fromEntries(sourceFields.map((key) => [key, typeof provenance[key] === "string" ? provenance[key] : null]));
  const license = "CC-BY 4.0";
  const attributionColumns = sourceFields.map((id) => ({ id, value: () => source[id] }));
  const format = args.format === "json" ? "json" : "csv";
  const meta = asRecord({
    collection: "papers", dataset, ...source, license, apiUrl: sourceUrl, exportedAt: generatedAt,
    note: typeof provenance.note === "string" ? provenance.note : null,
    freshness: envelope?.freshness ?? {}, missing, offset, total,
    filters: Object.fromEntries(Object.entries(args).filter(([key]) => !["format", "offset", "limit"].includes(key))),
  });
  const page = renderTabularPage(rows, [...columns, ...attributionColumns, { id: "license", value: () => license }], format, meta);
  const nextOffset = offset + page.rowCount;
  const hasMore = nextOffset < total;
  return {
    item: asRecord({
      format, filename: `research-${dataset}-offset-${offset}-${generatedAt.slice(0, 10)}.${format}`,
      offset, ...page, ...(format === "csv" ? { meta: { ...meta, rowCount: page.rowCount } } : {}),
    }),
    total, hasMore, nextOffset: hasMore ? nextOffset : null,
    truncated: page.rowCount < rows.length,
  };
}
