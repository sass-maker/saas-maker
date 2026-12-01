import { MAX_TEXT_LENGTH, type ToolResult } from "./contracts.js";
import { ConnectionError } from "./errors.js";
import { asRecord } from "./sanitize.js";

const FOOD_SOURCE = "https://food.significanthobbies.com";
const FOOD_SOURCE_NOTE =
  "This page export preserves the displayed nutrition verification status, measurement basis, and unknown values. Observation dates and per-record source evidence are available from get_food_product and are not included here. The Food catalog publication date is not a collection date.";

type FoodRecord = Record<string, unknown>;
type ExportColumn<T> = { id: string; value: (row: T) => unknown };

function csvCell(value: unknown): string {
  if (value == null) return "";
  const text = value instanceof Date ? value.toISOString() : typeof value === "object" ? JSON.stringify(value) : String(value);
  const numericCell = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(text);
  const spreadsheetFormula = /^[\s\p{Cc}\p{Cf}]*[=+\-@]/u.test(text);
  const safe = spreadsheetFormula && !numericCell ? `'${text}` : text;
  return /[",\n\r]/u.test(safe) ? `"${safe.replace(/"/gu, '""')}"` : safe;
}

// Keep the public Food export aligned with the UI library's `lib/export.ts` serializer.
function toCSV<T>(rows: T[], columns: ExportColumn<T>[]): string {
  const head = columns.map((column) => csvCell(column.id)).join(",");
  const body = rows.map((row) => columns.map((column) => csvCell(column.value(row))).join(","));
  return [head, ...body].join("\r\n") + "\r\n";
}

function toJSON<T>(rows: T[], columns: ExportColumn<T>[], meta: Record<string, unknown>): string {
  const exportedRows = rows.map((row) => Object.fromEntries(
    columns.map((column) => [column.id, column.value(row) ?? null]),
  ));
  return `${JSON.stringify({ meta, rows: exportedRows }, null, 2)}\n`;
}

function recordValue(value: unknown): FoodRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as FoodRecord
    : undefined;
}

function amount(value: number, unit: string): string {
  return `${value.toLocaleString("en-US", { maximumFractionDigits: 1 })} ${unit}`;
}

function basisLabel(value: unknown): string {
  if (value === "per_100g") return "per 100 g";
  if (value === "per_100ml") return "per 100 ml";
  if (value === "per_serving") return "per serving";
  return typeof value === "string" && value ? value : "basis not recorded";
}

function perBasis(value: unknown, unit: string, basis: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (basis === "per_100g") return `${amount(value, unit)} / 100 g`;
  if (basis === "per_100ml") return `${amount(value, unit)} / 100 ml`;
  if (basis === "per_serving") return `${amount(value, unit)} / serving`;
  return `${amount(value, unit)} · ${basisLabel(basis)}`;
}

const foodExportColumns: ExportColumn<FoodRecord>[] = [
  { id: "name", value: (product) => product.name ?? null },
  { id: "brand", value: (product) => product.brand ?? null },
  { id: "category", value: (product) => product.category ?? null },
  {
    id: "protein",
    value: (product) => {
      const nutrition = recordValue(product.nutrition);
      return perBasis(nutrition?.proteinGrams, "g", nutrition?.basis);
    },
  },
  {
    id: "calories",
    value: (product) => {
      const nutrition = recordValue(product.nutrition);
      return perBasis(nutrition?.calories, "kcal", nutrition?.basis);
    },
  },
  { id: "nutritionStatus", value: (product) => product.nutritionStatus ?? null },
];

export function buildFoodProductExport(options: {
  payload: unknown;
  args: Record<string, unknown>;
  sourceUrl: string;
  generatedAt: string;
}): Pick<ToolResult, "item" | "sourceEvidence" | "total" | "nextOffset" | "hasMore" | "truncated"> {
  const { payload, args, sourceUrl, generatedAt } = options;
  const rowsValue = recordValue(payload)?.products;
  const pagination = recordValue(recordValue(payload)?.pagination);
  const page = args.page;
  const pageSize = args.page_size;
  const products = Array.isArray(rowsValue) ? rowsValue : [];
  if (
    !pagination ||
    !Number.isInteger(page) ||
    !Number.isInteger(pageSize) ||
    pagination.page !== page ||
    pagination.pageSize !== pageSize ||
    typeof pagination.total !== "number" || !Number.isInteger(pagination.total) ||
    typeof pagination.pages !== "number" || !Number.isInteger(pagination.pages) ||
    pagination.total < products.length ||
    products.length > Number(pageSize) ||
    products.some((product) => !recordValue(product))
  ) {
    throw new ConnectionError("invalid_upstream_response", "Food returned an invalid product page for export.");
  }
  if (products.length === 0) {
    throw new ConnectionError("not_found", "No packaged-food rows are available on the requested page.");
  }

  const format = args.format === "json" ? "json" : "csv";
  const requestedPage = page as number;
  const requestedPageSize = pageSize as number;
  const rowCount = products.length;
  const exportedAt = generatedAt;
  const meta = {
    collection: "food",
    source: "Significant Hobbies Food",
    sourceUrl: FOOD_SOURCE,
    via: "public read-only API",
    viaUrl: sourceUrl,
    collectedAt: null,
    fetchedAt: generatedAt,
    note: FOOD_SOURCE_NOTE,
    page: requestedPage,
    exportedAt,
    rowCount,
  };
  const content = format === "csv"
    ? toCSV(products as FoodRecord[], foodExportColumns)
    : toJSON(products as FoodRecord[], foodExportColumns, meta);
  if (content.length > MAX_TEXT_LENGTH) {
    throw new ConnectionError(
      "invalid_upstream_response",
      "Food export exceeds the 20,000-character tool text bound. Reduce page_size or choose CSV.",
    );
  }

  const nextOffset = requestedPageSize * requestedPage;
  const hasMore = nextOffset < (pagination.total as number);
  const sourceEvidence = asRecord({
    food: {
      ...meta,
      pageSize: requestedPageSize,
      total: pagination.total,
      pages: pagination.pages,
      filters: {
        ...(args.q === undefined ? {} : { q: args.q }),
        ...(args.category === undefined ? {} : { category: args.category }),
      },
    },
  });
  const item = asRecord({
    format,
    filename: `food-products-${exportedAt.slice(0, 10)}.${format}`,
    page: requestedPage,
    pageSize: requestedPageSize,
    rowCount,
    content,
    ...(format === "csv" ? { meta } : {}),
  });

  return {
    item,
    sourceEvidence,
    total: pagination.total as number,
    nextOffset: hasMore ? nextOffset : null,
    hasMore,
    truncated: false,
  };
}
