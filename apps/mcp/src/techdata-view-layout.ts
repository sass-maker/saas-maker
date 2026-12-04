import { z } from "zod";

import type { ToolResult } from "./contracts.js";
import { ConnectionError } from "./errors.js";

// Mirrors TechData's share URL contract (High-Signal-App/techdata#68). A
// connector call can prepare a link without sending its filters upstream.
const origin = "https://data.highsignal.app";
const maxViewUrlLength = 16_384;
const viewPaths = [
  "/nomad/", "/ph/", "/food/products/", "/food/recipes/",
  "/papers/", "/papers/paths/", "/papers/cited/", "/papers/authors/",
  "/reddit/", "/reddit/posts/", "/podcasts/", "/podcasts/claims/", "/podcasts/people/",
] as const;
const layouts = ["auto", "cards", "table", "quotes"] as const;
type Layout = (typeof layouts)[number];
type ViewPath = (typeof viewPaths)[number];
const switchable: Partial<Record<ViewPath, readonly [Layout, ...Layout[]]>> = {
  "/nomad/": ["auto", "cards", "table"],
  "/podcasts/claims/": ["quotes", "table"],
};

export const techDataViewLayoutOperation = "prepareViewLayout";
export const techDataViewLayoutInput = z.strictObject({
  baseUrl: z.string().trim().min(1).max(maxViewUrlLength)
    .describe("A public TechData workbench link or collection path."),
  layout: z.enum(layouts).optional()
    .describe("Presentation mode. Omit to keep the current selection."),
  columns: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/u))
    .min(1).max(64)
    .refine((ids) => new Set(ids).size === ids.length, "Use each column ID once.")
    .nullable().optional()
    .describe("Exact visible column IDs from the workbench's columns parameter. Set null to restore defaults."),
});

function reject(message: string): never {
  throw new ConnectionError("invalid_input", message);
}

export function prepareTechDataViewLayout(args: unknown): ToolResult {
  const parsed = techDataViewLayoutInput.safeParse(args);
  if (!parsed.success) reject("Provide a TechData view link, a valid display mode or distinct column IDs.");
  const { baseUrl, layout, columns } = parsed.data;
  const url = URL.parse(baseUrl, origin);
  if (
    !url || url.origin !== origin || url.username || url.password
    || (!baseUrl.startsWith("/") && !baseUrl.startsWith(`${origin}/`))
  ) {
    reject("Use a public TechData workbench link or a path starting with /.");
  }
  const path = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  const collection = viewPaths.find((candidate) => candidate === path);
  if (!collection) reject("Open a supported TechData collection view.");
  const availableLayouts = switchable[collection];
  if (layout !== undefined) {
    if (!availableLayouts?.includes(layout)) {
      reject(availableLayouts
        ? `Use one of the available display modes: ${availableLayouts.join(", ")}.`
        : "This collection has a fixed display mode.");
    }
    if (layout === availableLayouts[0]) url.searchParams.delete("view");
    else url.searchParams.set("view", layout);
  }
  if (columns !== undefined) {
    if (collection === "/food/recipes/" && columns !== null) {
      reject("The recipe cards do not offer table column selection.");
    }
    if (columns === null) url.searchParams.delete("columns");
    else url.searchParams.set("columns", columns.join(","));
  }

  const selectedLayout = url.searchParams.get("view");
  const requestedColumns = url.searchParams.get("columns");
  url.searchParams.sort();
  const href = `${origin}${collection}${url.search}`;
  if (href.length > maxViewUrlLength) reject("Shorten the view URL before adding more layout settings.");
  return {
    schemaVersion: "1",
    ok: true,
    app: "TechData",
    tool: "prepare_techdata_view_layout",
    generatedAt: new Date().toISOString(),
    retrievalMode: "view-link",
    hasMore: false,
    truncated: false,
    item: {
      url: href,
      collection,
      layout:
        selectedLayout && availableLayouts?.some((value) => value === selectedLayout)
          ? selectedLayout
          : (availableLayouts?.[0] ?? null),
      availableLayouts: availableLayouts ?? [],
      requestedColumns: requestedColumns === null ? null : requestedColumns.split(",").filter(Boolean),
    },
    provenance: [{ label: "TechData Workbench", url: `${origin}${collection}` }],
  };
}
