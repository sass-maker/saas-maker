import { z } from "zod";
import { MAX_TEXT_LENGTH, type ToolResult } from "./contracts.js";
import { ConnectionError } from "./errors.js";

const text = z.string().max(MAX_TEXT_LENGTH);
const productSlug = z.string().min(1).max(200).refine((value) => value === value.trim() && !value.includes("\u0000"));
export const indexedProductHuntSlug = z.string().trim().pipe(productSlug);
const cursorPattern = /^([A-Za-z0-9-]{1,120})\.([1-9]\d{0,12})$/u;
const cursor = z.string().regex(cursorPattern);
const provenance = z.object({
  source: z.literal("Product Hunt"),
  sourceUrl: z.literal("https://www.producthunt.com/"),
  revision: z.string().min(1).max(120),
  collectedAt: z.null(),
  fetchedAt: z.string().optional(),
  via: text,
  viaUrl: z.literal("/api/files/ph/producthunt-full.parquet"),
  note: text,
});
const product = z.object({
  slug: productSlug,
  name: text.nullable(),
  tagline: text.nullable(),
  website_url: text.nullable(),
  categories: z.array(text).max(50),
  producthunt_url: text.nullable(),
});
const full = product.extend({ description: text.nullable() });
const preview = product.extend({ description_excerpt: text.max(640).nullable() });
const header = { cursor: cursor.nullable(), provenance };
const searchPages = z.object({ rows: z.array(preview).max(50), ...header });
const exportPages = z.object({ rows: z.array(full).max(20), ...header });
const record = z.object({ data: full, provenance });

export const indexedProductHuntFilters = {
  q: z.string().trim().max(300).refine(
    (value) => !value.includes("\u0000") && value.split(/\s+/u).filter(Boolean).length <= 12,
    "Use up to 12 search terms.",
  ).optional(),
  categories: z.array(z.string().trim().min(1).max(120).refine((value) => !value.includes("\u0000"))).max(12).optional(),
  website: z.enum(["yes", "no"]).optional(),
  cursor: cursor.optional(),
};

export function indexedProductHuntPath(path: string, args: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const key of ["q", "website", "cursor", "limit", "slug"]) {
    if (args[key] !== undefined && args[key] !== "") params.set(key, String(args[key]));
  }
  if (Array.isArray(args.categories)) {
    for (const category of args.categories) params.append("category", String(category));
  }
  return `${path}?${params.toString()}`;
}

export type ProductHuntIndexRead = "search" | "export" | "record";

function malformed(): never {
  throw new ConnectionError("invalid_upstream_response", "TechData returned an invalid Product Hunt index response.");
}

export function normalizeIndexedProductHunt(
  read: ProductHuntIndexRead,
  payload: unknown,
  args: Record<string, unknown>,
): Pick<ToolResult, "items" | "item" | "nextCursor" | "hasMore" | "sourceEvidence"> {
  if (read === "record") {
    const result = record.safeParse(payload);
    if (!result.success || result.data.data.slug !== args.slug) return malformed();
    return {
      item: result.data.data,
      hasMore: false,
      sourceEvidence: { provenance: result.data.provenance },
    };
  }
  const result = (read === "search" ? searchPages : exportPages).safeParse(payload);
  if (!result.success || result.data.rows.length > Number(args.limit ?? 10)) return malformed();
  const page = result.data;
  const next = page.cursor?.match(cursorPattern);
  const previous = typeof args.cursor === "string" ? args.cursor.match(cursorPattern) : undefined;
  if ((next && (next[1] !== page.provenance.revision || Number(next[2]) <= Number(previous?.[2] ?? 0))) ||
      (previous && previous[1] !== page.provenance.revision)) return malformed();
  return {
    items: page.rows,
    nextCursor: page.cursor,
    hasMore: page.cursor !== null,
    sourceEvidence: { provenance: page.provenance },
  };
}
