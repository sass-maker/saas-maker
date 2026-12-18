---
name: site-health
description: Route site health, Microsoft Clarity traffic, AI indexing, technical SEO, agentic growth cycles, competitive content coverage, performance, visibility trends, and public guest-journey audits to one relevant Fleet subskill.
---

# site-health — fleet website measurement (routing parent)

Route by intent. Each subskill's SKILL.md is the full protocol — read the
one you need, not all of them.

| Intent | Read and follow |
|---|---|
| AI/agent readiness: llms.txt, /api/ai, index.md, robots vs AI crawlers, GEO surfaces | `skills/agent-ready/SKILL.md` |
| On-page SEO: title/meta/canonical/OG/JSON-LD/hreflang/sitemap coverage | `skills/seo-audit/SKILL.md` |
| Agentic SEO / FirstIndex-style growth cycles: opportunities, briefs, writing, QA, publication evidence, conversions and refreshes | `../agentic-seo/SKILL.md` |
| SEO market research: keywords, search competitors, backlink prospects, local-search opportunities, optional provider metrics | `skills/seo-research/SKILL.md` |
| SEO content sufficiency: article inventory, competitive intent/page gaps, comparison/alternative/use-case pages, create or publish missing pages | `skills/content-coverage/SKILL.md` |
| Performance: Core Web Vitals, Lighthouse, "why is X slow" | the global `web-perf` skill |
| Outcome trends: SERP classes over time, "did results move", weekly run | `skills/geo-observatory/SKILL.md` |
| Microsoft Clarity health: sessions, browser counts, missing tracking, source integrity, feature adoption, or fleet-wide Clarity testing | `../clarity-fleet-health/SKILL.md` — pick its mode: `source-audit` (credential-free wiring), `cached-health` (counts, no network), `provider-refresh` (explicit live refresh only), `mcp-investigation` (optional, one project) |
| Microsoft Clarity setup: creating projects, assigning IDs, wiring a surface, repairing receipt drift | `../clarity-fleet-health/references/rollout.md` |
| Canonical-root crawl and source fixes | Run `node scripts/ahrefs-site-audit-health.mjs`, then report every **error** action with its owning repo. Apply fixes only when they fall inside the scope the owner requested; list the rest. The working path is the local sitemap crawl. Ahrefs Health Scores are optional and currently blocked (Infisical `AHREFS_API_KEY` returns 401). See [canonical-root site audit](../../docs/ahrefs-site-audit.md). Do not deploy. Do not invent ratings. |
| Public usability: click around, guest journeys, blank/broken pages, navigation, search/detail, downloads, primary product actions | `skills/public-product-smoke/SKILL.md` |

## Combined mode — "full health check"

For "audit everything", "full health check", or "fleet health scorecard",
run the relevant subskills above and reconcile their evidence in the private
App Health Fleet workspace. There is no active portfolio scorecard script in this
repository; its former implementation is retained only under
`preserved/legacy-fleet-tooling/`.

## Conventions (all subskills)

- Before turning search/AI measurements into content changes or outcome claims,
  read [evidence and exact-edit review](../seo-research/references/opportunity-review.md).
  This preserves collector ownership and permits an explicit leave-alone result.

- Targets resolve via `scripts/lib/registry.mjs`.
  `../app-health/local/fleet-owner/catalog/generated/operations.json` is the generated product
  list from App Health’s canonical owner catalog. Optional agent-surface metadata may enrich it but does not replace it.
- Reports land at `docs/<skill>-latest.md`.
- Evidence over vibes: cite URLs/numbers for every failing grade.
