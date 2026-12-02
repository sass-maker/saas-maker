import { z } from "zod";
import { ConnectionError } from "./errors.js";

const pricingRanks = { free: 0, freemium: 1, paid: 2, unknown: null } as const;
const linkTypes = ["follow", "nofollow", "unknown"] as const;
const prices = ["free", "freemium", "paid", "unknown"] as const;
const sortFields = ["dr", "name", "category", "type", "link", "pricing", "retrieved"] as const;

export const launchdeskFilters = {
  q: z.string().trim().max(200).optional(),
  category: z.string().trim().max(100).optional(),
  link: z.enum(linkTypes).optional(),
  pricing: z.enum(prices).optional(),
  minimum_dr: z.number().int().min(0).max(100).optional(),
  submission_route_only: z.boolean().optional(),
  playbook: z.enum(["has_playbook", "catalog_only"]).optional(),
  sort_by: z.enum(sortFields).default("dr"),
  sort_direction: z.enum(["asc", "desc"]).default("desc"),
};
const catalogFilters = z.object(launchdeskFilters);

const destinationSummary = z.object({
  name: z.string().min(1),
  domain: z.string().min(1),
  category: z.string(),
  type: z.string().nullable(),
  pricing: z.enum(prices),
  link: z.enum(linkTypes),
  dr: z.number().finite().nullable(),
  retrieved: z.string().nullable(),
  measured: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  hasSubmissionRoute: z.boolean(),
  hasPlaybook: z.boolean(),
  canonicalUrl: z.string().startsWith("https://sassmaker.com/launchdesk/"),
});

const publicCatalog = z.object({
  freshness: z.string().min(1),
  destinations: z.array(destinationSummary),
});

type DestinationSummary = z.infer<typeof destinationSummary>;
type SortField = (typeof sortFields)[number];

function sortValue(row: DestinationSummary, key: SortField): string | number | null {
  if (key === "pricing") return pricingRanks[row.pricing];
  if (key === "link" && row.link === "unknown") return null;
  if (key === "retrieved" && row.retrieved && !Number.isFinite(Date.parse(row.retrieved))) return null;
  const value = row[key];
  return typeof value === "string" ? value.toLowerCase() || null : value;
}

function compareKnown(left: string | number | null, right: string | number | null, direction: string) {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  const compared = typeof left === "number" && typeof right === "number"
    ? left - right
    : String(left).localeCompare(String(right));
  return direction === "desc" ? -compared : compared;
}

export function queryLaunchdeskCatalog(payload: unknown, args: Record<string, unknown>) {
  const source = publicCatalog.safeParse(payload);
  if (!source.success) {
    throw new ConnectionError("invalid_upstream_response", "Launchdesk returned an invalid public catalog.");
  }
  const filters = catalogFilters.parse(args);
  const query = filters.q?.toLowerCase();
  const minimum = filters.minimum_dr ?? 0;
  const destinations = source.data.destinations.filter((row) =>
    (!query || `${row.name} ${row.domain}`.toLowerCase().includes(query)) &&
    (!filters.category || row.category === filters.category) &&
    (!filters.link || row.link === filters.link) &&
    (!filters.pricing || row.pricing === filters.pricing) &&
    (!filters.submission_route_only || row.hasSubmissionRoute) &&
    (!filters.playbook || row.hasPlaybook === (filters.playbook === "has_playbook")) &&
    (minimum === 0 || (row.dr !== null && row.dr >= minimum))
  );
  destinations.sort((left, right) =>
    compareKnown(sortValue(left, filters.sort_by), sortValue(right, filters.sort_by), filters.sort_direction)
      || left.name.toLowerCase().localeCompare(right.name.toLowerCase())
  );
  return { destinations };
}
