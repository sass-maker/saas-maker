# SaaS Maker MCP Connections

## Capability review

MCP CI checks ownership, data classes and reviewed gateway mappings with
the [capability registry](README.md#review-mcp-capabilities). Direct and local
tool definitions remain subject to their own repositories’ checks.

## Connection inventory (2027-01-02)

`pnpm run connections` groups gateway, direct and local entries by product.
Anchor uses only the hosted account connection. Until rollout of the App Health
reader in sass-maker/app-health#347, publication includes an unverified retired row for older collectors. No local Anchor probe runs.

## Paths (2026-12-27)

The anonymous `/paths/mcp` adapter uses versioned public exports on paths.significanthobbies.com. Five read-only tools support discovery, evidence review, comparisons, descriptive counts and random selection. No account access or writes.

## Calorie screen verification (2026-12-25)

Hosted Calorie can request one preview from its signed foreground app. Only the requesting connection can retrieve the user-approved JPEG, once within two minutes. Requires migration 0011 and a compatible iPhone build.

## Native iCloud renewal preparation (2026-12-20)

The shared companion has a dormant native-device enrollment and renewal
protocol for the existing pinned Apple owner. It requires the additive
`0004_native_devices.sql` migration before its next release, including browser-only
deployments. The companion deploy guard enforces that prerequisite. Native
renewal also requires a separate
product-specific native CloudKit API identifier, explicitly authorized device
signing identity, and matching native-client integration. Browser credentials
retain their original encrypted format and API identifier. The native renewal
binding and gateway markers remain disabled pending real-device and Apple
qualification. The production browser pairing remains available.

## Anchor private iCloud MCP write qualification (2026-12-20)

The shared private iCloud companion framework connects Anchor through its own
Worker, encrypted Apple session store and native SwiftData CloudKit projection.
Production qualification verified private reads across all six supported record
types against the native Mac store. An authorized ChatGPT saved-tag creation
imported into the Mac with the same native UUID; a rename in the native Anchor
UI exported to iCloud and returned the updated version through the MCP.
ChatGPT archive, restore and final archive each advanced the CloudKit version;
the native Mac store confirmed the final archived state of the same UUID.

This source enables general saved-tag mutations at the companion after
qualification. Every mutation still requires the
separately consented `anchor.icloud.write` scope, product-specific runtime
activation, explicit operation confirmation and a verified Apple session for
the same OAuth subject. Saved-tag create, rename, recolor, archive and restore
are generally enabled. Project and goal creation, renaming, recoloring, symbol
changes, archive and restore are a separate owner-only qualification group.
The candidate companion exposes their safe scalar fields with native UUIDs and
optimistic record versions. Native import, reverse edit and archive/restore
qualification are required before broader metadata activation. The command
adapter can queue device-confirmed focus and planner operations and read
receipts. Its owner-only companion group and gateway marker allow qualification
after native opt-in and a fresh device heartbeat; actual execution and receipt
remain separate acceptance checks. See
[the framework setup](private-icloud/README.md).

Session diagnostics source adds nullable last-rotation and disconnect metadata.
Apple authorization expiry and ambiguous single-use-token failures require
reconnection with the same pinned account. A valid replacement response header
is retained if the response body cannot be decoded. Apply migration 0002 before
shipping the companion. Existing disconnected rows retain unknown historical
causes. The pairing page explains Apple's longer sign-in option.

## Calorie shared iCloud companion migration (2026-12-20)

The shared framework now supports Calorie's existing native journal contract,
including the eleven record schemas, nutrition and fasting reads, confirmed
record writes and account revocation. The dedicated Calorie companion database
has the shared pairing, diagnostic and browser-revocation schema. Its existing
Google/Apple owner pin was migrated with a NULL credential and requires fresh
Apple authorization to that same owner.

Migration `0003_browser_revocation.sql` has been applied to Anchor's dedicated
companion database. Verify that its Wrangler migration list is empty before
deploying the shared Worker to expose independent browser revocation there as well.

Calorie's hosted connector now uses its qualified dedicated companion as its
only upstream. Real owner-authorized browser CRUD and atomic saved-food logging,
native iPhone import, reverse native edit and cleanup all passed on 21 Dec 2026.
Its journal mutations remain restricted to the exact qualification subject
and delegated write consent. Removing the `calorie` write marker retains
shared private iCloud read access. The historical product Worker and D1 data
remain available to their existing consumers and for deliberate rollback.

Both companion configurations enable owner-only device-assisted renewal using
separate native API identifiers. The gateway renewal markers expose the device
management tools after the corresponding signed native builds are available for
explicit owner enrollment and qualification. The companion independently
checks the exact qualification subject and delegated write consent.

## Calorie iCloud MCP (2026-12-19)

The Calorie Worker is live at tag 94f5d20ec4e629a7117d5d2517839742cd7f2dba with migration 0009 applied and the production CloudKit API secret binding. The gateway read stage is live at tag 0724d54d7dc3c96489a4dd91c66b00de889fec35. A real connected ChatGPT read reached the private iCloud endpoint and correctly returned reconnect_required before Apple pairing. The existing ChatGPT plugin refreshed its tool catalog. Auth0 defines both delegated scopes and its third-party user grant permits both.

The original private iCloud activation enabled the 14-tool catalog. The owner completed Google and Apple pairing after the Worker redirect fix. A live private-journal or private Sync-zone readiness read must precede deployment. If the private database has no Sync zone yet, the first confirmed record creation initializes the same zone as Calorie on iPhone. Users must reconnect and grant calorie.write before any journal mutations can run. Native records that have yet to sync remain device-local until the next iCloud sync. The later shared companion migration replaces these historical hosted fallback stages. The `calorie` write marker still governs the shared companion's delegated write listing. The connection status includes a browser account-verification and revocation link.

## Anchor account MCP activation (2026-11-08)

The Anchor proxy and companion product authorization are deployed. Auth0 now
has the exact resource `https://mcp.significanthobbies.com/anchor/mcp`,
`anchor.read` / `anchor.write`, RS256 and one-hour tokens. User consent cannot
be skipped; machine-to-machine access is disabled. The branded hostname
`anchor-mcp.significanthobbies.com` is deployed. Provided-client OAuth sign-in
has succeeded. A normal Codex client completed account/planner reads, disposable
metadata CRUD, stable-request replay and stale-version conflict checks. The
temporary record remained absent after cleanup and native sync.

Use `https://mcp.significanthobbies.com/anchor/mcp` for Codex and other clients
that require the metadata resource identifier to match the connected URL.
Its hostname is deployed as an Anchor-only alias; the branded ChatGPT endpoint
is retained. The Auth0 audience and product JWT contracts are unchanged.
The target native device applied a same-day copy command with zero affected
records. ChatGPT authentication succeeded before the discovery repair; actual
post-fix ChatGPT tool refresh remains unverified because desktop window controls
are unavailable. No new OAuth access is needed to retry that saved connection.

The native proxy preserves an empty HTTP 202 acknowledgement for initialized
notifications without a request ID. Tool responses retain strict JSON filtering;
202 acknowledgements carrying content or a request ID are rejected. This
repairs the discovery failure observed after successful OAuth sign-in.

This source sets the nonsecret `MCP_ENABLED_WRITE_PRODUCTS` binding to `anchor,anime-list,swe-interview-prep`. The release
operator verifies the product Worker’s published tool manifest before merging and
deploying this gateway. The deployment script enforces clean main and current
MCP CI. Removing `anime-list` disables mutations through the gateway while
keeping read grants usable. The production monitor and activation verifier
expect the write-enabled deployment and will report the missing write scope
during a deliberate rollback. Anime List independently controls its own endpoint. Anonymous
initialization still returns the OAuth challenge; tool access requires Auth0
authorization, exact resource/scopes and independent product account isolation.
Removing `anchor` from the binding or restoring the previous disabled Worker
version closes authenticated tool access without changing account data.
Removing `swe-interview-prep` hides and blocks its 13 learning-record write
tools while its read tools keep working; the product independently requires
`swe-interview-prep.write` in the delegated scope for every mutation.

Public Mac build 32 remains notarized. Installed local build 33 uses the merged
PersonalSyncKit affiliation repair: repeated native polls preserve unchanged
planner versions, while a real edit advances the version once. Its signed
production archive passes the native regression suite and independent Codex
review, but public build 33 publication waits for a working Apple notarization
profile. The original private interruption-note boundary is unchanged.

Actual separate read-only-token and second-account tests, ChatGPT post-fix
acceptance and mixed-version/device continuity remain unverified. Existing
read-only connections retain their permissions. No directory submission is claimed.

## Starboard public repository comparison

The existing Starboard connection supports comparisons of two to four public
catalog IDs using the same stored repository metadata as its detail read. Each
row retains its source URL and unavailable IDs are reported with their status.

## Why / What

ChatGPT Connections is Fleet's shared MCP gateway for existing product data.
The gateway uses explicit tool allowlists for Anchor account actions and Anime
List library, preference, feedback and franchise-monitor edits. Anime List reads
use `anime-list.read`. Mutations also require `anime-list.write`, runtime
activation, and independent authorization by Anime List. Public product routes
remain anonymous. Calorie uses user-scoped federated read access. CodeVetter and other device-local
sources remain outside this gateway.

The separate local Free AI stdio adapter reads the public model catalogue and
aggregate routing ledger. Ledger calls are limited to the explicit `meme-lab`
and `knowledge-base` project IDs and a seven-day maximum window; they retain
the source's empty-cohort and privacy fields. This local adapter does not add a
hosted Worker route or change MCP client configuration.

Mutations outside the approved Anchor and Anime List tool allowlists, device-only data upload,
unscoped private Significant Hobbies records, and the full local Research Papers
corpus remain out of scope.

## Public discovery (source, not deployed)

The anonymous landing directory now has `/index.md`, negotiated Markdown,
`/api/md/`, `/api/md/_catalog`, `/llms.txt`, `/llms-full.txt`, `/ai.txt`,
`/api/ai`, `robots.txt` and `sitemap.xml` on each hosted hostname. Only `/` is
registered for page export; personal MCP data and authentication routes remain
excluded. Endpoint rows and shared copy come from the HTML source data, with
parity tests covering the remaining authored narrative.

Allowing GPTBot, ClaudeBot, Google-Extended, Applebot-Extended, CCBot and
Bytespider on public pages is an explicit owner decision. These source changes
do not establish production deployment or successful AI indexing.

## Source migration completed (2026-11-08)

SaaS Maker is the active publisher for the shared gateway. The former repository's
publisher is fail-closed and its workflows are disabled. Its source and review
history remain retained. Releases use the owning `mcp-ci.yml` at the exact main
revision and the guarded `apps/mcp` deployment command. This source cutover does
not establish authenticated-owner acceptance for every connection.

## Dependencies

- Cloudflare Workers for the Streamable HTTP OAuth resource server.
- Auth0 free plan for owner identity, consent, CIMD client
  registration, access/refresh tokens, and revocation.
- `jose` for audience-bound Auth0 JWT and JWKS verification.
- Existing read-only product APIs and public exports for upstream data.
- ChatGPT web developer mode for hosted MCP registration.

## Timeline

- 2026-12-01 — The local Free AI stdio adapter adds a bounded public routing
  ledger read scoped to `meme-lab` or `knowledge-base`. Fixture tests verify
  anonymous fixed-origin GETs, exact project/window matching, and honest empty
  cohorts. A real stdio smoke returned a two-day empty cohort for each project;
  zero returned requests and `coverage: "empty"` do not establish service
  health or traffic outside those windows. The gateway package check passes.

- 2026-12-04 — High Signal's existing read-only tool catalog includes the public
  hit-rate dataset with full JSON and CSV downloads and independently labeled
  live prediction and replay rows.
- 2026-12-04 — High Signal's existing read-only tool catalog includes the public
  convergence label ledger with the original backtest timestamp, baseline,
  hit counts, rates, and lift.
- 2026-12-04 — TechData's existing connection prepares shareable Workbench layout links. It preserves filters and sort and applies the selected columns and display mode inside the gateway.
- 2026-12-02 — TechData adds public Reddit community browsing and CSV/JSON
  export to its existing anonymous connection. The backing source explicitly
  reports when the catalog has no unexpired captures.
- 2026-12-01 — High Signal adds public Daily Brief date discovery, exact dated
  edition reads, and paged reader-selection and full-section browsing.
- 2026-12-01 — TechData adds CSV and JSON export for the four public Research
  Papers tables, preserving their filters, ranking order, and export provenance.
- 2026-12-01 — TechData adds CSV and JSON export for filtered podcast episodes,
  verified speakers, and the source's bounded claim search window. Exports
  retain publisher provenance and verified speaker attribution.
- 2026-11-30 — TechData's existing anonymous connection adds public reading
  paths, cited works and author rankings. The daily monitor exercises Food,
  Product Hunt's published lookup, Nomad Atlas, Podcasts and Research Papers
  independently. All five use the same TechData connection.

- 2026-10-29 — Source and full history absorbed into SaaS Maker at `apps/mcp`
  from `f56529540ac553b47bd0ccc1e0008fc2db8fb9d4`. OAuth scopes, route behavior,
  Worker configuration, dependency lock and published endpoint identities are
  unchanged. The only intentional runtime differences are the public discovery
  contact URL and outbound User-Agent source URL, which now identify SaaS Maker.
  Gateway listing support links also use SaaS Maker; product-owned contacts stay
  unchanged. The package retains an independent lock boundary. Root workflows
  provide exact-revision CI and production monitoring. This source move alone
  is not deployment or authenticated-owner acceptance evidence.

- 2026-09-11 — Called all seven installed consumer connections directly.
  High Signal, Research Papers, Significant Hobbies and Starboard returned
  successful read-only responses. Reader, Calorie and Anime List returned
  `UNAUTHORIZED` with `oauth_token_invalid_grant`, requiring reauthentication
  of their saved app grants before owner-data reads can be verified. This is
  a fresh consumer-session result, not evidence of an upstream product failure.
  High Signal's successful connection still returns an empty current Brief;
  useful publication remains owned by High Signal. No private record bodies
  were retained and no product data was changed.

- 2026-09-10 — Public upstream reads now send a truthful gateway User-Agent
  so Starboard can identify the client. Anonymous requests still send no
  credentials; all 108 tests and type checks pass locally.

- 2026-09-07 — Restored the four installed High Signal methods alongside the
  newer daily/evidence tools at runtime release `4a050690`. Exact-revision CI
  and 107 tests passed; all four methods were called successfully through the
  installed ChatGPT connector. The production monitor now calls the installed
  brief method and passed 47 checks with one expected empty-dataset pagination
  skip. High Signal owns publication-date and ingestion recovery separately.

- 2026-08-30 — Deployed the user-scoped SWE Interview Prep connection at `learn-mcp.significanthobbies.com`. Its two private tools read the product-owned daily priority and progress projections through the exact `swe-interview-prep.read` Auth0 audience; five curriculum tools remain read-only. Product and gateway CI, Worker deployment, protected-resource metadata, host isolation, and unauthenticated fail-closed smokes pass. ChatGPT plugin creation and the authenticated owner smoke remain the final client gate.
- 2026-08-22 — Made the repository public after a full 27-commit credential
  scan found only one deterministic test fixture and no tracked secret files or
  credential-shaped issue/PR content. Public visibility restored GitHub Actions;
  the Personal Apps read-only route passed CI, merged, and deployed at exact SHA
  `b296e05910ca808ce436f47bc0c1ecb1844f04c0` with 100% traffic. The route
  remains fail-closed pending owner OAuth activation.
- 2026-08-21 — Extracted the complete Worker, auth boundary, monitoring,
  listing packages, tests, and history into the standalone
  `sass-maker/chatgpt-connections` repository. CI and the SHA-tagged manual
  deploy guard are now repository-local. No deployment or provider mutation
  occurred.
- 2026-08-12 — Added a redacted 32-case live submission preflight for the four
  anonymous plugins and fail-closed tracking for remaining browser/OAuth gates.
- 2026-08-11 — Added the fixed-route Worker implementation, OAuth isolation,
  public/private security schemes, tests, path-scoped CI, and guarded manual
  deployment path.
- 2026-08-11 — Replaced the custom Cloudflare Access OAuth bridge and KV token
  state with an Auth0 resource-server boundary, CIMD, and no-card cost guard.
- 2026-08-11 — Configured the free Auth0 tenant, verified the Google owner,
  enabled CIMD/resource compatibility, and created four exact one-hour API
  audiences with default third-party user grants.
- 2026-08-11 — Released the SHA-tagged gateway, verified all OAuth/resource
  metadata, initialized all eight routes, and completed representative public
  tool calls without retaining record bodies.
- 2026-08-11 — Released Reader, Calorie, and Anime List federated verifiers;
  attached seven independent branded custom domains; published seven complete
  OpenAI listing packages; and passed branded OAuth plus live read-only,
  host-isolation, and mutation-absence checks.

## Products

The owner approved retiring Reader on 2026-11-29. Its hosted route, listing,
monitoring and local adapter were removed from the gateway source.

- `fleet-chatgpt-connections` — Live SHA-tagged Cloudflare Worker at the
  compatibility `workers.dev` origin and the branded domains in the README.
- Private Personal Apps route at `/personal-apps/mcp`, deployed in prepared
  state with the exact `personal-apps.read` OAuth scope.
- The original plugin set includes Calorie, Anime List, Starboard, High Signal,
  Significant Hobbies, and Research Papers. See the README for current endpoints.
- Setline remains a fail-closed compatibility route and is not published.

## Features (shipped)

- Fixed per-product Streamable HTTP MCP routes with explicit read-only tools.
- Anonymous public routes that reject credentials.
- Auth0 subject, exact route audience, lifetime, and product-read permission
  checks for federated personal routes, repeated by the owning product API.
- Bounded requests, responses, upstream timeouts, safe CORS, no-store private
  responses, and secret-safe logging.
- Exact per-tool OAuth or no-auth security declarations.
- Exact-revision SaaS Maker MCP CI and a clean-main, green-CI, SHA-tagged manual deploy gate.
- Free Auth0 tenant activation with CIMD, PKCE/refresh metadata, exact
  resource audiences, one-hour RS256 tokens, owner allowlisting, and
  third-party user grants; DCR, custom domains, and paid features stay off.
- Production metadata/JWKS verification and status-only public/private smoke
  receipts. Setline remains fail-closed until its first owner token exists.
- Branded hosts with isolated OpenAI plaintext-challenge bindings;
  absent challenge secrets fail closed until the portal creates each draft.
- Portal-ready listing packages with branded icons, legal/support links,
  starter prompts, release notes, and positive/negative review tests.
- Reproducible public listing evaluations with no retained prompts, arguments,
  source records, upstream errors, or credentials.

## Work queue

[SaaS Maker GitHub Issues](https://github.com/sass-maker/saas-maker/issues)

## 2026-12-19: Local DaddyRad activity

The stdio adapter adds three read-only activity tools. Browser domains and
Mac app intervals require independent startup grants. No hosted route changed.

## 2026-11-12: DaddyRad source consolidation

The local DaddyRad stdio adapter is part of MCP Connections at
`local/daddyrad`, transferred from the former `daddyrad-mcp` source container.
Its eight tools, scope selection and privacy contracts are unchanged. Engine
revisions remain exact; SwiftPM fetches them directly instead of requiring
sibling checkouts. Dedicated macOS CI runs the native tests and protocol driver.
This source move does not activate a hosted route or install a client connection.

Fleet source review covers the active public directory, including products
without a registered MCP server. It checks source drift centrally. Runtime
tool lists, authorization and denial tests remain product responsibilities.

The unprivileged monitoring job includes a per-project source review with
local CI qualification. App Health displays these observations separately
from runtime availability. A failed source comparison requires review. A
missing scan supplies no positive evidence. The collector rollout accepts
a temporary retry without the seven Paths checks only after an HTTP 400.
