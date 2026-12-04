import { z } from "zod";

import type { ToolResult } from "./contracts.js";
import { asConnectionError, ConnectionError } from "./errors.js";
import type { ReadResponse } from "./http.js";

export const starboardComparisonOperation = "compareRepositories";
export const starboardComparisonIds = z.array(z.number().int().positive()).min(2).max(4)
  .refine((ids) => new Set(ids).size === ids.length, "Use distinct public catalog repository IDs.");

const catalogRepository = z.object({
  repo: z.object({
    id: z.number().int().positive(),
    full_name: z.string().regex(/^[A-Za-z0-9-]{1,39}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/u),
    description: z.string().max(2_000).nullable(),
    language: z.string().max(100).nullable(),
    stargazers_count: z.number().int().nonnegative(),
    archived: z.boolean(),
    topics: z.array(z.string().max(100)).max(50),
    repo_created_at: z.iso.datetime({ offset: true }).nullable(),
    repo_updated_at: z.iso.datetime({ offset: true }).nullable(),
  }),
});

export async function compareStarboardRepositories(
  ids: number[],
  read: (id: number) => Promise<ReadResponse>,
): Promise<ToolResult> {
  const outcomes = await Promise.all(ids.map(async (id) => {
    try {
      const response = await read(id);
      const parsed = catalogRepository.safeParse(response.payload);
      if (!parsed.success || parsed.data.repo.id !== id) {
        throw new ConnectionError("invalid_upstream_response", "Starboard did not return the requested catalog record.");
      }
      const repo = parsed.data.repo;
      return {
        repository: {
          id: repo.id,
          full_name: repo.full_name,
          html_url: `https://github.com/${repo.full_name}`,
          description: repo.description,
          language: repo.language,
          stargazers_count: repo.stargazers_count,
          archived: repo.archived,
          topics: repo.topics,
          repo_created_at: repo.repo_created_at,
          repo_updated_at: repo.repo_updated_at,
          catalog_source: response.sourceUrl,
        },
        sourceUrl: response.sourceUrl,
      };
    } catch (error) {
      const { code, retryable } = asConnectionError(error);
      return { unavailable: { id, code, retryable } };
    }
  }));
  const repositories = outcomes.flatMap((outcome) => outcome.repository ? [outcome.repository] : []);
  const unavailable = outcomes.flatMap((outcome) => outcome.unavailable ? [outcome.unavailable] : []);
  return {
    schemaVersion: "1",
    ok: true,
    app: "Starboard",
    tool: "compare_repositories",
    generatedAt: new Date().toISOString(),
    retrievalMode: "public-api",
    hasMore: false,
    truncated: false,
    item: { scope: "public-catalog", comparable: repositories.length >= 2, repositories, unavailable },
    provenance: outcomes.flatMap(({ sourceUrl }) => sourceUrl ? [{ label: "Starboard", url: sourceUrl }] : []),
  };
}
