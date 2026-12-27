import { z } from "zod";
import type { AppDefinition, ToolDefinition } from "./apps.js";
import type { ToolResult } from "./contracts.js";
import type { ReadResponse } from "./http.js";
import { ConnectionError } from "./errors.js";
import { asRecord, sanitize, sanitizationTruncated } from "./sanitize.js";

const origin = "https://paths.significanthobbies.com";
const mode = "public-paths-snapshot";
const id = z.string().min(1).max(120).regex(/^[\p{L}\p{M}0-9-]+$/u).describe("Exact profile ID from search_lives");
const audit = z.enum(["source_verified", "partial_source_verification", "source_verification_failed", "not_independently_audited"]);
const age = z.number().int().min(0).max(120);
const support = z.number().int().min(0).max(2);
const term = z.string().trim().min(1).max(100);
const filters = {
  q: term.optional().describe("Substring of name, ID, field or first 140 characters of the milestone"),
  field: term.optional().describe("Exact field, e.g. Music, Chess or Founder/Entrepreneur"),
  cohort: term.optional().describe("Exact cohort label from search results"),
  min_age: age.optional(), max_age: age.optional(),
  audit: audit.optional().describe("Source availability status, not claim verification"),
  family_support: support.optional().describe("Editorial early family financial or platform support score (0–2). Zero does not prove absence."),
};
const limits = "Selected breakthroughs only. Counts describe the archive, not success rates or causes. Scores are editorial, not merit. Zero does not prove absence; null means unassessed. Source audits check availability, not claims. Cite the linked profiles and check original sources.";
function tool(title: string, description: string, inputSchema: ToolDefinition["inputSchema"], operation = "index"): ToolDefinition {
  return { title, description, inputSchema, operation, mode };
}
export const paths: AppDefinition = {
  id: "paths", name: "Paths", serverName: "fleet-paths-readonly", baseUrl: origin, baseUrlEnv: "PATHS_BASE_URL",
  instructions: "Explore documented milestones, circumstances and timelines. " + limits,
  operations: {
    index: { path: () => "/data/mcp/v1/index.json" },
    life: { path: args => `/data/mcp/v1/life/${encodeURIComponent(id.parse(args.id))}.json` },
  },
  tools: {
    search_lives: tool("Search lives", "Find public profiles by name, milestone excerpt, field, age or circumstances. Use returned IDs for details.", {
      ...filters, limit: z.number().int().min(1).max(20).default(10), offset: z.number().int().min(0).max(100000).default(0),
    }),
    get_life: tool("Get a life", "Read a timeline, evidence context, original source links and editorial annotations.", { id }, "life"),
    compare_lives: tool("Compare lives", "Read two to four distinct profiles side by side in input order, without ranking them.", {
      ids: z.array(id).min(2).max(4),
    }, "life"),
    find_patterns: tool("Find patterns", "Count matching archive entries by field, cohort, milestone age, family support score or source status. Includes unknowns.", {
      ...filters, group_by: z.enum(["field", "cohort", "age", "family_support", "audit"]).default("field"),
    }),
    random_life: tool("Discover a life", "Pick one random matching profile and return its timeline and sources.", filters),
  },
};

const row = z.tuple([id, z.string(), z.string(), z.string().nullable(), age.nullable(), audit, support.nullable(), z.string()]);
const factor = z.number().int().min(-1).max(3).nullable();
const record = z.object({
  id, name: z.string(), field: z.string(), cohort: z.string().nullable(), age: age.nullable(), milestone: z.string(),
  timeline: z.array(z.object({ year: z.number().nullish(), age: z.number().nullish(), when: z.string().optional(), title: z.string(), description: z.string() })).min(1),
  annotations: z.object({ earlyFamilyFinancialOrPlatformSupport: support.nullable(), personalEndowment: factor,
    inheritedLeverage: factor, ecosystem: factor, confidence: z.string() }).nullable(),
  context: z.array(z.string()), sources: z.array(z.url({ protocol: /^https?$/ })).min(1),
  audit, auditDate: z.string().nullable(),
});
function key(text: string) {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}
function link(slug: string) { return `${origin}/person/${encodeURIComponent(slug)}/`; }
type Read = (op: string, args: Record<string, unknown>) => Promise<ReadResponse>;

async function detail(read: Read, slug: string) {
  const parsed = record.safeParse((await read("life", { id: slug })).payload);
  if (!parsed.success || parsed.data.id !== slug) throw new ConnectionError("invalid_upstream_response", "Invalid or mismatched Paths profile.");
  return { ...parsed.data, url: link(slug) };
}

async function matches(read: Read, args: Record<string, unknown>) {
  const f = z.object(filters).parse(args);
  if ((f.min_age ?? 0) > (f.max_age ?? 120)) throw new ConnectionError("invalid_input", "Minimum age exceeds maximum age.");
  const parsed = z.array(row).min(1).safeParse((await read("index", {})).payload);
  if (!parsed.success || new Set(parsed.data.map(r => r[0])).size !== parsed.data.length) {
    throw new ConnectionError("invalid_upstream_response", "Invalid Paths index.");
  }
  const q = key(f.q ?? "");
  return parsed.data.filter(([slug, name, field, cohort, years, status, score, excerpt]) =>
    (!q || key([slug, name, field, excerpt].join(" ")).includes(q)) &&
    (!f.field || key(field) === key(f.field)) && (!f.cohort || key(cohort ?? "") === key(f.cohort)) &&
    (f.min_age === undefined || (years !== null && years >= f.min_age)) &&
    (f.max_age === undefined || (years !== null && years <= f.max_age)) &&
    (!f.audit || f.audit === status) && (f.family_support === undefined || f.family_support === score));
}

export async function pathsResult(toolName: string, args: Record<string, unknown>, read: Read): Promise<ToolResult> {
  const base: ToolResult = {
    schemaVersion: "1", ok: true, app: paths.name, tool: toolName, generatedAt: new Date().toISOString(),
    retrievalMode: mode, hasMore: false, truncated: false,
    provenance: [{ label: "Paths archive", url: origin + "/explore/" }, { label: "Methodology", url: origin + "/methodology/" }],
    sourceEvidence: { limits, scales: "Family financial or platform support 0–2. Other condition scores −1 to 3. Never sum these scores." },
  };
  const details = async (ids: string[]) => {
    if (new Set(ids).size !== ids.length) throw new ConnectionError("invalid_input", "Use distinct profile IDs.");
    const lives = await Promise.all(ids.map(slug => detail(read, slug)));
    const items = lives.map(life => asRecord(sanitize(life)));
    base.provenance.push(...lives.map(life => ({ label: life.name, url: life.url })));
    return { ...base, truncated: sanitizationTruncated(lives), ...(ids.length === 1 ? { item: items[0]! } : { items }) };
  };
  if (toolName === "get_life") return details([args.id as string]);
  if (toolName === "compare_lives") return details(args.ids as string[]);
  const rows = await matches(read, args);
  if (toolName === "random_life") {
    if (!rows.length) throw new ConnectionError("not_found", "No matching lives.");
    return details([rows[Math.floor(Math.random() * rows.length)]![0]]);
  }
  if (toolName === "find_patterns") {
    const columns = { field: 2, cohort: 3, age: 4, audit: 5, family_support: 6 };
    const group = args.group_by as keyof typeof columns;
    const counts = new Map<string | number | null, number>();
    for (const entry of rows) {
      const value = entry[columns[group]]!;
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return { ...base, item: { group_by: group, matched: rows.length, counts: Array.from(counts, ([value, count]) => ({ value: sanitize(value), count })) } };
  }
  const start = args.offset as number;
  const end = start + (args.limit as number);
  const items = rows.slice(start, end).map(([slug, name, field, cohort, years, status, score, excerpt]) =>
    asRecord(sanitize({ id: slug, name, field, cohort, age: years, audit: status, family_support: score, excerpt, url: link(slug) })));
  return { ...base, items, total: rows.length, hasMore: end < rows.length, nextOffset: end < rows.length ? end : null };
}
