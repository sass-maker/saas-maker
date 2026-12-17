# Portfolio catalog

The generators use the owner-local catalog at `app-health/local/fleet-owner/catalog/projects.json`
when it exists. Before the move, they continue to use `site-health/catalog/projects.json`.
Edit the single selected file. Site Health and SaaS Maker paths may be compatibility
symlinks to it. Generators refuse to run if those paths refer to different files.
Public projection generation checks that ownership even when
`FLEET_PUBLIC_PRODUCTS_PATH` is set. The override accepts a standalone fixture
when no owner catalog exists, or an alias to the selected catalog.

SaaS Maker owns the public projection and shared generators. The source schema version is 2.

## Project structure

Each product identity has these sections (optional fields stay absent):

| Section | Meaning |
| --- | --- |
| `id`, `name` | Stable product identity and display name |
| `classification` | Future form, category, kind, family, tier and attention |
| `purpose` | Personal use, money/brand, unmet need and audience |
| `lifecycle` | Activity status, resume condition, priority and scope decision |
| `sharing` | Shareability decision and retained readiness evidence |
| `ownerNotes` | Exact original notes and owner narrative, without paraphrasing |
| `repositories` | Local/source paths, repository URL, visibility and aliases |
| `deployment` | Deployment status, domains, authentication, targets and database dependencies |
| `presentation` | Public listing metadata and directory details, including the original maker note |
| `systems` | Per-project policy for each downstream system manifest (Clarity receipt, footer surfaces, GEO queries, actions policy, AI-visibility, journeys, PSI target, site probe, journey probe) |
| `retainedFields` | Any unmapped fields, retained verbatim rather than discarded |

`classification.futureForm` is the owner classification.
`classification.purposeCategories` is a non-exclusive array of intended reasons
for keeping an application: `attention-money-grabber`, `learn-skill-showoff`,
and `personal-use`. Each primary/active application has at least one tag;
CodeVetter has all three. Every Song Is a Website has only
`attention-money-grabber`. The owner's 2026-10-23 correction classifies the current
Daddy-series and iOS apps, HeyPace, Live, RolePatch and Starboard as external
commercial/attention bets, with personal use retained as an overlapping purpose.
Web Playables, App Health and Formula Composition Engine are internal personal
tools, exempt from competitive SEO/GEO scoring. These scope decisions supersede
the earlier assignments and do not reopen deferred development or change lifecycle.
These tags are separate from topic category, lifecycle, readiness, measured
usage and earned revenue. A public URL alone does not establish commercial
intent; an experimental stack alone does not establish a learning purpose.
Personal use includes private Fleet infrastructure. Historical components may
omit the array. Counts per tag overlap; report the unique application total
separately. The singular mapping remains only for reading historical snapshots.
`sharing.shareable` is the authoritative owner shareability decision. Primary and
active projects are shareable; inactive projects may also be shareable. Readiness
evidence stays separate and is not rewritten by this classification rule.
`lifecycle.status` is the primary/active/inactive lifecycle.
`deployment.status` describes operational state. The older
`lifecycle.portfolioStatus` and `sharing.readyToBeShared` remain evidence from the
previous schema; they do not override those authoritative decisions. This
migration preserves differing values; it does not invent resolutions.

Top-level `repositoryReview.repositories` retains original repository entries.
Linked rows inherit their product classification; standalone rows retain their
own classification. Repository counts are not product counts.

Top-level `infrastructure`, `geoIdentities`, `_meta` and all unknown fields are
preserved. Infrastructure dependencies and evidence have not been removed.
`publicDirectory` retains export metadata and any unmatched entries; matched
project metadata now lives in `presentation.directory`.

## Generated views

Run after editing:

```sh
pnpm catalog:sync
pnpm --dir ../app-health/local/fleet-owner docs:projects
```

- `generated/public.json`: public projection. `products` and `pastProjects`
  contain only explicitly shareable, non-hidden listings. `directory` and
  `archivedDirectory` expose current and archived profiles with reviewed
  presentation fields and explicit availability labels; private/internal
  profiles omit operational domains and destination URLs. Past standalone
  repositories remain separate from those roster counts.
- Owner `catalog/generated/repository-classifications.md`: private repository review table.
- Owner `catalog/generated/operations.json`: private, generated compatibility
  view for existing tools. The owner backend’s `apps/backend/config/projects.json` links here. Never edit
  either path. It is a disposable output, not a classification source.
- Per-system policy manifests are generated in place by `catalog:sync` from the
  `systems` sections: `tooling/config/{clarity-projects,clarity-journeys,
  clarity-capabilities,sites,entity-identity-canonical,entity-identity-sources,
  ai-client-standard,design-workflow}.json` and the owner backend’s
  `apps/backend/config/{footer-surfaces,geo-observatory,project-actions-policy,
  ai-visibility,psi-portfolio-targets,root-brands,root-search-queries,
  search-console,indexnow,capabilities}.json`. Never hand-edit these; edit the
  catalog and re-sync. Fleet-global blocks live under top-level `systems`;
  per-project entries live under `projects[].systems`. Each ordered manifest
  stores its `order` list so regeneration is stable. Legacy local consumers
  can link `site-health/catalog/generated` to the owner’s generated directory
  and link individual `site-health/apps/backend/config` policy files to the
  corresponding owner files. The legacy `config/projects.json` link must reach
  the generated operations view. Keep any independent historical copies in the
  archive checkout, outside the compatibility paths.
- `tooling/config/design-policy.json` projects the four Fleet design/quality
  blocks; `tooling/config/ui-adoption.json` projects optional per-project UI
  evidence in catalog order. See the canonical
  [design and quality policy](../tooling/docs/design-quality-policy.md).
- `tooling/config/app-health-native-applicability.json` is generated from
  `projects[].systems.appHealth` alongside those policy manifests.
- App Health's `apps/probe/journeys.json` is generated from
  `projects[].systems.probe` (ordered by top-level `systems.probeJourneys`).
  Journeys are public GET requests only: the sync rejects methods, bodies,
  query strings and credentials. App Health's probe reads this file by default.
- The complete active monitoring roster is owner-local setup data at App Health's
  ignored `.fleet-local/monitoring-policy.json`, including explicit local/private
  limits. It is uploaded through the authenticated workspace policy API, never
  bundled into the public dashboard or published as a catalog projection.
  An isolated writer can generate both outputs with
  `node scripts/sync-app-health-monitoring.mjs --target /path/to/app-health`.
  Use that command to bootstrap a fresh checkout; ordinary `catalog:sync`
  preserves its existing rule of skipping unavailable sibling output directories.
  The target App Health checkout must retain its `.fleet-local/` ignore rule.

App Health browser visitors are inferred from catalogued browser surfaces.
Projects with no reportable browser audience may set
`systems.appHealth.browserVisitors` to an explicit `not-applicable` policy with
a non-empty `reason` and a `sourceIssue` URL. The generated
`tooling/config/app-health-native-applicability.json` carries that reason and
issue reference. This affects applicability labels only; an observed positive
visitor count remains visible.

Every project declares all nine per-project systems keys (eight policy manifests plus the journey `probe`). A value of
`{"absent": "<reason>"}` records an intentional non-entry — it documents the
posture in the catalog without emitting anything to that manifest, and the
generated manifest simply drops it. Active projects carry their live policy or
an absent reason; inactive projects carry the same nine cells with
inactive-scoped reasons (and an explicit `ignored` actions policy), so every
project's systems posture is explicit: a real entry, or a written reason there
is none.

The public website and GitHub profile consume the hosted filtered export at
`https://sassmaker.com/portfolio.json`. Public builds do not read the raw catalog.
Raw source, operations output and migration backups are gitignored; a new private
operational checkout needs the owner-provided source file.

## Preservation and checks

`scripts/catalog-schema.mjs` defines a reversible field mapping. Unknown fields,
missing values, nulls, empty values and exact strings are preserved. Source checks
reject fields that would be silently lost during compatibility generation.

```sh
pnpm catalog:test-schema
pnpm catalog:check-source
pnpm catalog:check-operations
pnpm catalog:check-public
pnpm catalog:check-table
```

The September 12 migration has a byte-for-byte pre-migration snapshot and SHA-256
receipt under Site Health’s `catalog/backups/`. Its inverse transformation matched
every original value, and its public output matched the old output exactly.
Backups are recovery snapshots, never consumer inputs. Keep this directory and
the source in the owner's local backup.

Historical owner narratives are an immutable archive, not editable classifications.
The mapping is documented in `field-map.md`.
