# SaaS Maker MCP Connections

ChatGPT Connections is the shared MCP gateway in SaaS Maker for
selected products. It routes data according to each product's existing storage boundary:

- CodeVetter stays local and is available only to Codex through its installed
  repository-scoped STDIO sidecar.
- Cloud-backed products are independent ChatGPT web apps backed by fixed
  Streamable HTTP routes on one Cloudflare Worker.
- Private hosted routes use Auth0 as the OAuth 2.1 authorization
  server. ChatGPT receives an audience-bound MCP access token, and that same
  token is verified again by the product API before its subject is mapped to a
  product account. Shared application PATs are never used for these routes.
- Public hosted routes are anonymous and can read only approved public APIs or
  exports.

[`docs/api-parity.md`](docs/api-parity.md) defines the exact parity guarantee:
complete parity with each approved MCP contract, not with every product
API. Anchor adds a separately scoped account and native-action route, enabled
for controlled account qualification through its versioned activation binding.
Excluded writes, administrative surfaces, and device-private fields remain
deliberately unavailable.

Secure MCP Tunnel is not required for this phase. Device-only products need an
approved local or cloud data boundary before adding a hosted connection.

## Find a connection

From `apps/mcp`, run `pnpm run connections` for the product inventory or
`pnpm run connections anchor` for one product. After building, run
`node scripts/connections.mjs` for JSON without package manager output.

Each product groups its gateway routes, directly monitored HTTP endpoints
and local CI targets. Aliases share one gateway entry. Prepared routes may
be inactive. The inventory describes source configuration only. Use the
monitor for availability and the authorized client for enabled tools.
Grouping never combines grants or exposes a new endpoint.

## Review MCP capabilities

From `apps/mcp`, run `pnpm run capabilities` to check the reviewed registry.
The existing MCP CI job runs the same check through `pnpm check`.
Use `pnpm run connections` to locate a product across transports.

Preview the difference between two sets of scopes offline.

```sh
pnpm run capabilities swe-interview-prep swe-interview-prep.read
pnpm run capabilities swe-interview-prep swe-interview-prep.read swe-interview-prep.write --include-gated
```

The second preview includes staged operations. These are source projections.
Runtime discovery also depends on product activation, the upstream catalog
and user consent. The preview never grants access or calls a service.

1. Look up the task and handler in `capabilities.lock`. Each operation row
   records the connection, tool and optional choice, handler, adapter operation
   or native dispatch, required scopes and activation status.
2. Keep one owner repository and a conservative data class per connection in
   `capability-owners.json`. Classes are public, personal, sensitive or operator.
   Mixed connections use the most restrictive applicable classification.
3. Reuse the existing task when possible. Keep options with different grants
   separate. Test authorized and denied calls, including cached callers.
4. Run the check again. Inspect the reported additions and removals, then edit
   only the intended lock entries. Explain why an existing operation cannot
   serve the task and include the change in advertised names in the PR.

The check compares exact mappings and detects copied adapter bindings.
Human review still decides semantic overlap. External connections are tracked
at the connection level. Their own repositories verify tool-level contracts.
Personal Apps remains prepared with no declared operation list.

## Local DaddyRad connection

[DaddyRad](local/daddyrad/README.md) is the local Swift stdio
connection for PerformanceDaddy, ContextDaddy, StorageDaddy and BrowserDaddy.
Its source, native tests and macOS CI live here with the other MCP connections.
It is read-only by default, with explicit filesystem scopes and no hosted route.
The optional `--smart-cleanup` grant can read the exported summary and open
DaddyRad to request a review. It cannot start cleanup. Build and client setup
are in its README. On macOS, run `pnpm check:daddyrad` from this directory.

## Hosted routes

The compatibility workers.dev origin remains active. Public submissions use a
different branded hostname for every plugin so OpenAI can verify and retain one
independent domain challenge per submission.

Eight original hostnames passed the live monitor on 2026-09-07. Anchor's canonical
and branded hosts were deployed and checked on 2026-11-08. The table lists active
hosts; the planned-hostnames section below remains separate.

| Product | Production MCP URL | ChatGPT auth | Upstream boundary |
| --- | --- | --- | --- |
| Calorie | `https://calorie-mcp.significanthobbies.com/calorie/mcp` | OAuth, `calorie.read` | Calorie verifies the caller token and resolves its Auth0 subject to that user's account |
| My Anime List | `https://anime-mcp.significanthobbies.com/anime-list/mcp` | OAuth, `anime-list.read` and optional `anime-list.write` | Scoped catalog, library and discovery tools. Writes require both delegated scopes. |
| Starboard | `https://starboard-mcp.codevetter.com/starboard/mcp` | None | Public repository search, details, comparisons and previews, catalog updates, and repository-level tool adoption evidence |
| High Signal | `https://mcp.highsignal.app/high-signal/mcp` | None | Daily Brief, paginated news archive, retained story detail, and published signals |
| TechData | `https://mcp.highsignal.app/techdata/mcp` | None | Public collections, cross-collection search, published Product Hunt browse and lookup, food, Nomad Atlas search and comparisons, podcast records, and Research Papers exports |
| Significant Hobbies | `https://hobbies-mcp.significanthobbies.com/significant-hobbies/mcp` | None | Public hobby, experience, and PUBLIC-timeline projections only |
| Paths | `https://hobbies-mcp.significanthobbies.com/paths/mcp` | None | Public profiles, timelines, comparisons, counts and random discovery |
| Research Papers | `https://papers-mcp.highsignal.app/research-papers/mcp` | None | Approved public hot, sleeper, and reading-path exports only |
| SWE Interview Prep | `https://learn-mcp.significanthobbies.com/swe-interview-prep/mcp` | OAuth, `swe-interview-prep.read`; writes `swe-interview-prep.write` after activation | Native learning-record server: adaptive daily priority, curriculum search, profile, knowledge state, courses, sessions, resources, assessments and curriculum gaps |
| Anchor | `https://mcp.significanthobbies.com/anchor/mcp` | OAuth, `anchor.read`; activated writes require `anchor.icloud.write` | Anchor Account only. Hosted journal and device commands depend on enrollment and grants. |

TechData's Research Papers tools cover workbench filters and sorting, the
published hot and sleeper rankings, reading paths, top cited works, and author
rankings. Citation counts retain their published
global and in-corpus meanings. The Product Hunt tools browse the published
reading catalog and retrieve exact product details. Full-catalog search is
available in TechData's web workbench.
Food product and recipe tools default to the original Food API. The optional
`TECHDATA_FOOD_SOURCE=techdata` setting selects the same tools through
`https://data.highsignal.app/api/food/` and retains the published source evidence.
Enable it after TechData independently serves the Food catalog and supports
all recipe filters and sorts.
For a coordinated hosted cutover, run `pnpm run deploy --food-source techdata`
from this package and run `pnpm verify:food-source techdata`. The latter makes
five anonymous public tool calls, annotated as QA, and checks the source on each.
To roll back while the original Food API is available, deploy with
`--food-source food` and verify with `pnpm verify:food-source food`.
An ordinary guarded deployment reads the verified version serving 100% of traffic
and carries its public Food source forward. A version predating the selector
uses the original Food API. Split traffic or unverifiable metadata stops an
ordinary deployment before upload.
For local adapters, an explicit base URL or `FOOD_API_URL` continues to select
a raw Food endpoint. Cross-collection comparisons always use TechData.

The Reddit tools browse retained communities by date and coverage and prepare
CSV or JSON downloads with source attribution. The download rechecks retention.

### Planned hostnames (no DNS yet)

These routes exist in code but are not deployed. The hostnames below do not
resolve and are not registered in `wrangler.jsonc`.

| Product | Planned MCP URL | ChatGPT auth | Upstream boundary |
| --- | --- | --- | --- |
| Anime List | `https://catalog-anime-mcp.significanthobbies.com/anime-list-public/mcp` | None | Prepared anonymous proxy exposing only six public catalog/discovery tools |
| SaaS Maker | Withheld pending separate qualification | None | Privacy-checked public `/mcp-catalog.json` portfolio projection; existing first-party `https://sassmaker.com/mcp` remains available |
| Drank | `https://domains-mcp.sassmaker.com/drank/mcp` | None | Live rating for one validated public hostname |
| Setline | `https://setline-mcp.significanthobbies.com/setline/mcp` | Owner token | Owner-only Setline projection |
| Personal Apps | `https://personal-apps-mcp.significanthobbies.com/personal-apps/mcp` | OAuth, `personal-apps.read` | Prepared native personal-platform proxy |

`mcp.significanthobbies.com` is deployed as an Anchor-only alias. Other product
paths are not served on this host; their immutable Auth0 audience identifiers
and branded endpoint hosts remain unchanged. The additional Anchor branded
endpoint is `https://anchor-mcp.significanthobbies.com/anchor/mcp`.

Setline remains available only on the compatibility endpoint and is not one of
the ten listing packages. It retains the existing owner-only token bridge
until its separate account boundary is ready.

Research Papers' local corpus search, detail, similarity, RAG, PDFs, and ingest
are not hosted. The public Significant Hobbies connector does not expose private
records; consented Anchor data uses its separately authorized account route.

## OAuth and secret boundary

Auth0 owns MCP client registration, authorization codes, consent,
access/refresh tokens, rotation, and revocation. The Worker is an OAuth
resource server: it publishes route-specific protected-resource metadata,
proxies Auth0 authorization-server discovery for older clients, validates
Auth0 JWTs with `jose` against Auth0's remote JWKS, and forwards only a verified
Calorie, Anime List, SWE Interview Prep, or Anchor caller token to that matching
product.

Every federated private request must have the exact Auth0 issuer, the route's
fixed canonical product resource in `aud`, an RS256 signature, a lifetime no
longer than one hour, a supported federated subject, and the route's single
read permission for existing read-only routes. Anime List accepts legacy read grants. Its library, preference, feedback and franchise-monitor mutations require both delegated `anime-list.read` and `anime-list.write`. Anchor read tools require
`anchor.read`; its mutation tools require both `anchor.read` and `anchor.write`.
The Anime List connection initially asks for read access and advertises its write tools to read-only clients. A write request can prompt ChatGPT to obtain the extra permission. If a client does not support incremental prompts, connect the private MCP URL `https://anime-mcp.significanthobbies.com/anime-list/mcp?access=write` to request both scopes during OAuth, then request the write action again. In ChatGPT, use a custom MCP connection if the installed connection has a fixed URL. The audience and the account permission checks remain the same.
Protected-resource metadata on each distinct public hostname
advertises that canonical resource. The product repeats the checks and maps the
subject to its own account; a missing account returns 403 without an owner
fallback. OAuth bearer values and private response bodies are not logged or
cached. No OAuth KV, product PAT, Auth0 Management API token, client secret,
cookie key, or owner email is needed by the gateway for those three products.

The Auth0 environment is cost-gated: use its standard hosted `*.auth0.com`
tenant domain, stay within the free plan, and do not enable a custom domain or
another paid feature. The Worker rejects custom issuers. Client registration
uses Auth0 Client ID Metadata Documents (CIMD); open dynamic client
registration stays disabled. No payment card is required for this setup, and
any non-zero charge requires new owner approval.

Required Worker binding names (values stay outside git):

- `SETLINE_MCP_TOKEN`
- `AUTH0_ISSUER`
- `AUTH0_OWNER_USER_ID`

After the OpenAI portal generates domain challenges, add the matching optional
`OPENAI_CHALLENGE_*` secret named in
[`docs/listings/plugins.json`](docs/listings/plugins.json). Each branded host
returns only its own plaintext token and otherwise fails closed with 404.

## Local CodeVetter

CodeVetter is the only Codex connection in this scope. Enable each repository
inside CodeVetter at **Settings → Agent MCP**, then add the exact generated
command, database path, and opaque repository ID to Codex under a stable unique
name. Do not insert or enable repository scopes directly in SQLite.

On the current host, the installed sidecar and database are present,
`knowledge-base` is indexed only partially, and no repository MCP scope is
enabled. CodeVetter activation therefore remains consent-pending. Anime List
and every other hosted product must not be added to Codex.

## Readiness matrix

| Product | Source | Protocol | Auth/config | Client |
| --- | --- | --- | --- | --- |
| CodeVetter | Sidecar/database verified | STDIO implementation ready | In-app repository consent pending | Codex registration pending |
| Calorie | Federated account API and tests live | Branded gateway route live | Canonical Auth0 API/grant verified | OpenAI portal draft/submission pending |
| Setline | API projection ready | Live Worker route; OAuth metadata verified | Auth0 API/grant ready; owner account/token pending, route fails closed | ChatGPT app deferred |
| My Anime List | Federated native MCP and tests live | Branded token-forwarding proxy live | Canonical Auth0 API/grant verified | OpenAI portal draft/submission pending |
| Anime List | Public native catalog live | Six-tool anonymous proxy implemented; not deployed | No auth | Activation pending |
| Starboard | **Public API unreachable — blocked upstream** (see [Known outages](#known-outages)) | Anonymous branded route live | No auth | Submission blocked until the upstream fix ships |
| High Signal | Public surface live | Anonymous branded route live | No auth | OpenAI portal draft/submission pending |
| TechData | Public collections and source-attributed read APIs live | Anonymous branded route live | No auth | Configured in ChatGPT and Codex |
| Significant Hobbies | Hobbies, experiences, and public timelines live | Anonymous branded route live | No auth | OpenAI portal draft/submission pending |
| Research Papers | Public exports live | Export-only branded route live | No auth | OpenAI portal draft/submission pending |
| SWE Interview Prep | Native `/api/mcp` server in the product (deployed 2026-11-28, migration 0004) | Branded route proxies natively; 13 write tools enabled via `MCP_ENABLED_WRITE_PRODUCTS` | `swe-interview-prep.read` and `swe-interview-prep.write` on the Auth0 API and the ChatGPT client grant | Live OAuth write smoke passed 2026-11-29 through `learn-mcp.significanthobbies.com` (Worker `51d0cf16`); synthetic records removed |
| SaaS Maker | Public agent projection live | Gateway route implemented; not deployed | No auth | Activation pending |
| Drank | Public validated lookup live | Gateway route implemented; not deployed | No auth | Activation pending |

No OAuth KV is required. Deployment evidence for each federated connection is
listed above. OpenAI portal drafts, per-draft domain
challenge secrets, reviewer-account fixtures, retained ChatGPT evaluations,
review, and publication remain; Setline is not part of this publication.

The three prepared routes—public Anime List, SaaS Maker, and Drank—are
intentionally not deployed. Their domains, production
monitoring claims, OpenAI drafts, and challenge secrets remain activation work.
LoopTV, PostTrainLLM, and What It Takes to Win are explicitly **not needed for
now** and are outside the release surface. The full eligibility review is in
[`docs/non-ios-eligibility.md`](docs/non-ios-eligibility.md).

The SaaS Maker public catalog can also be connected at
`https://sassmaker.com/mcp` over Streamable HTTP, with no credentials. It serves
product search and details, public surfaces and published learnings, bounded
search and exact detail for the public funding snapshot, and exact-hostname
Launchdesk destination details. Funding and Launchdesk judgments remain
distinct from program claims and destination outcomes; each result carries its
published snapshot or research evidence.

## Development and verification

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm exec wrangler deploy --dry-run
pnpm exec wrangler dev
pnpm verify:activation -- --issuer https://tenant.us.auth0.com/
```

The credential-free activation verifier checks Auth0 authorization-server
metadata, CIMD compatibility, PKCE S256, refresh/offline scopes, and an
RS256 signing key. After the gateway exists, add its origin to verify the
compatibility proxy plus every exact private protected-resource document:

```bash
pnpm verify:activation -- \
  --issuer https://tenant.us.auth0.com/ \
  --gateway https://mcp.example.com
```

For the public plugin topology, verify each private plugin on its distinct
branded hostname (Setline remains excluded until it is published):

```bash
pnpm verify:activation -- \
  --issuer https://tenant.us.auth0.com/ \
  --branded
```

The JSON receipt always lists the gates it cannot prove from public metadata:
the owner allowlist, registered Auth0 API audiences, paid-feature
settings, a real authorization-code/PKCE exchange, refresh rotation, and grant
revocation. Those remain manual or live-token activation evidence; a passing
metadata receipt is not full OAuth acceptance.

Production deployment is intentionally available only as `pnpm run deploy`. That
command requires a clean, synced `main`, a successful SaaS Maker `mcp-ci.yml` run at the exact
current revision, and an exact 40-character Git SHA tag on the uploaded Worker
version.

When the workflow index omits a successful run for the current main commit,
pass its GitHub Actions run ID with `pnpm run deploy -- --ci-run-id 12345678901`. The command
verifies the run directly through GitHub, including its repository, workflow,
branch, commit and completed result.

A clean detached linked worktree at the refreshed exact `origin/main` may use
that same explicit main CI receipt when the primary checkout has local work.

After the Fleet owner API audience, owner identity and private App Health reader
are qualified, enable the owner-only read route with
`pnpm run deploy -- --ci-run-id 12345678901 --fleet-owner-read enable`. The deploy
command derives the activation configuration from the tracked gateway config,
preserves the existing public Food selector and OAuth secret binding names, and
adds the exact owner hostname and named private service binding. The ordinary
deploy leaves the initially disabled mode in place and preserves an already
activated owner route. Ambiguous or incomplete activation metadata blocks deploy.
If rolling back to a version predating the owner-host request fence, detach the
`mcp.sassmaker.com` custom domain and verify its detachment before restoring that
older version.

STDIO entrypoints remain for source diagnostics and rollback, but are not
registered in Codex:

```bash
pnpm doctor -- calorie
pnpm start:calorie
```

Generated binding types come from `wrangler types`; rerun
`pnpm types:worker` after changing `wrangler.jsonc`.

## Production monitoring

`pnpm monitor:production` runs the credential-free production contract suite.
It checks health and hostname isolation for each monitored route. Public routes
also verify MCP initialization, read-only tool catalogs, representative bounded
reads, and mutation rejection. Collection tools additionally verify non-overlapping
first, middle, and terminal pages with one stable exact total and valid
continuation state. Private routes verify OAuth challenges and metadata. Anime List also runs a
credential-free, one-result read against its native MCP catalog so healthy OAuth
metadata cannot mask a broken product tool. The default monitor also checks
discovery, tool catalog, a one-result read, and pagination at
`https://sassmaker.com/mcp`. The JSON receipt retains only status codes, protocol/schema fields, server/tool names,
item counts, scopes, resource identifiers, and timestamps. It never retains
bearers or source record bodies.

The daily suite also checks the existing Anchor, App Health owner and core,
RolePatch, Fleet Mail, and High Signal native endpoints independently of the
branded gateway routes. Private checks exercise anonymous access denial and
OAuth discovery where supported. The Fleet owner route is an expected active
production connection, so losing it records failed boundary checks. RolePatch additionally negotiates its supported
protocol and lists its catalog; this does not exercise owner data or writes.
High Signal's public native MCP additionally exercises its read-only catalog
and a bounded coverage read, with sample records disabled.

Manual authenticated acceptance can pass short-lived bearer headers through
`runProductionMonitor({ personalAuthorizations })`. When supplied,
Calorie and Anime List each receive the same three-page pagination check; the
headers and source records are never copied into the receipt. The monitor never requires owner credentials.

The three-page pagination probe needs at least three full pages of live data.
When a public dataset is genuinely smaller than that, the check records
`status: "skipped"` with `skipReason: "pagination_dataset_too_small"` instead of
failing, and the receipt summary reports skips separately from passes. A skip
never masks a defect: a non-200, an `isError` result, a malformed page, an
unstable total, invalid continuation state, overlapping pages, or a page that
ignores the `limit` argument all still fail.

GitHub Actions runs the same suite daily at 03:17 UTC and on manual dispatch.
The redacted receipt is retained for 30 days even when a check fails.
When the repository variable `FLEET_MCP_HEALTH_PUBLICATION` is enabled, the
same workflow submits only check identities, statuses, safe codes, summary,
source revision and run identity to App Health's production collector. The
publication-only job uses a method-and-path-bound GitHub OIDC assertion and the restricted
`fleet-production-mcp-health` environment. Publication requires an explicit
receiver acknowledgement, and retains check failures. The workflow has no
long-lived publication credentials.

```bash
pnpm monitor:production -- --output production-monitor-receipt.json
```

## Known outages

### Current public qualification — 2026-09-07

Fresh production monitoring passed 47 checks, failed zero and skipped one
High Signal pagination check because the dataset is too small for three pages.
Starboard's previously reported upstream outage is no longer reproducible:
initialization, all four read-tool declarations, representative reads and
three-page pagination passed against production.

An independent MCP SDK client connected to the branded Starboard endpoint and
called `search_repositories` for `sqlite` with a limit of two. It returned
`sqlite/sqlite` and `asg017/sqlite-vec`, descriptions, public repository links,
a total of 145, and a continuation offset of two with upstream provenance.
That is a useful public discovery flow. It does not establish the freshness of
all repository metadata or qualify private account connections.

The redacted [verification receipt](docs/verification/2026-09-07-public-mcp.json)
retains protocol outcomes and public identifiers. Research Papers and Significant
Hobbies also passed representative reads and three-page pagination. High Signal
returned a brief, but a small pagination dataset is not evidence of broad source
coverage or a complete ingestion pipeline.

Remaining work is real ChatGPT installation/use, private OAuth consent and
account isolation, refresh/revocation, and activation of the explicitly planned
hostnames. Public metadata checks do not prove those flows. Task reconciliation
found zero open issues; none were closed. These gates remain unfinished here.

## Submission evaluations

`pnpm eval:submission:public` executes the five positive and three negative
listing cases for each anonymous plugin against its live branded MCP endpoint.
The receipt contains only case numbers, tool names, result shapes, item counts,
status codes, and pass/fail state; it never retains prompts, arguments, source
records, upstream failures, or credentials.

```bash
pnpm eval:submission:public -- --output public-submission-evals.json
```

The default command evaluates 32 public server cases across four eligible
live listings. Programmatic evaluation with prepared routes included covers
48 cases across six eligible listings. Both exclude the withheld SaaS Maker
gateway endpoint. The suite deliberately reports
`private_authenticated_evaluations` and `chatgpt_model_behavior` as manual
gates: OAuth plugins still require owner and non-owner browser sign-in, and each
listing must be exercised in ChatGPT before submission.

## Activation and revocation

1. In the free Auth0 tenant, enable CIMD and the resource-parameter
   compatibility profile, create one API for each exact canonical private resource
   with its matching read permission. For Anime List, also register
   `anime-list.write` on the Anime List API and allow that permission in the
   third-party user grant for clients that can request write consent. Add the
   default third-party user grant,
   request `offline_access`, and keep open dynamic client registration
   disabled. Set each API access-token lifetime to one hour or less.
2. Confirm Auth0 metadata advertises CIMD, PKCE S256, refresh tokens, and
   `offline_access`. Record the standard hosted issuer
   and Setline owner user ID as Worker bindings without exposing their values.
   Run the pre-deployment activation verifier and retain only its
   credential-free JSON result.
3. Deploy the product verifiers first, then run the Fleet deployment and
   zero-cost guards and deploy the exact reviewed gateway Git SHA through the
   manual path.
4. Verify product-scoped OAuth discovery, consent, refresh/revocation, product
   account isolation, and anonymous production probes without retaining private
   bodies. Re-run the activation verifier against each branded private origin.
5. Create one OpenAI Universal MCP draft per qualified listing package. Private routes use
   OAuth; public routes use no authentication. Put each portal-generated domain
   token in only its matching `OPENAI_CHALLENGE_*` Worker secret. Skip records
   marked `endpointWithheld`, including the prepared SaaS Maker gateway listing,
   until a separate endpoint is authorized and qualified.
6. Enable CodeVetter repositories in its own UI and register only those
   generated configs in Codex.

Disabling one ChatGPT app, revoking one OAuth grant, or revoking one product
read token affects only that product. CodeVetter revocation uses its in-app
Disable action and removal of its Codex entry. No rollback deletes application
or repository data.

Retained evaluation prompts remain in [evaluations.md](docs/evaluations.md).
Runtime decisions are in [runtime-compatibility.md](docs/runtime-compatibility.md).


Anchor is the first native account-action connection under controlled qualification. Anime List also supports explicitly scoped library and discovery edits. Anchor uses an exact tool allowlist, separate
read/write scopes and independent account authorization at the product. Its
runtime activation gate closes when its versioned binding is absent. See
[account actions and activation](docs/api-parity.md#account-actions-and-native-products).

## Check Fleet sources

From a current SaaS Maker checkout in `apps/mcp`, run the following after
fetching the active repositories. The second command substitutes a committed
candidate for one project's main branch.

```sh
node scripts/fleet-sources.mjs --local "$HOME/Desktop/fleet"
node scripts/fleet-sources.mjs --local "$HOME/Desktop/fleet" pace "$HOME/Desktop/fleet/pace"
```

The local check uses SaaS Maker HEAD and sibling origin/main refs. It verifies
the active catalog against the public directory. CI checks public main branches
daily and on relevant SaaS Maker PRs. It reads Git objects without executing
external code. A sibling PR needs its own pre-merge check. The central job
detects changes on sibling main after merge.

Each project has a row in `fleet-sources.json`, including those without MCP.
Direct and local connections point to their source owner. Include imported
catalogs and grouped choices in `catalogs`. The scanner also looks for common
server registrations and JSON-RPC tool methods. For protocol references
outside known catalogs, it compares just the matching lines. New languages,
dynamic registrations and indirect definitions may need explicit coverage.

The lock records source revisions, not counts of live tools. Inspect a changed
file in its owning repository with `git diff OLD_BLOB NEW_BLOB` using the Git
object IDs in the diff. Run the product's own discovery, dispatch and denial
tests. Review any new capability, alternatives, grants and confirmation
requirements. Update only the reviewed rows in `fleet-sources.lock`. Even a
nonfunctional edit to a registered source file needs review.

When local CI qualification is enabled, the monitor also compares tracked
sources with the reviewed inventory for each project. The GitHub runner
publishes only the project check ID and status in the signed receipt.
An unavailable scan leaves source review missing in App Health. A mismatch
requires inspection in Fleet MCP source review CI. Check runtime health
independently. A matching file revision does not establish live access.
