# Source allowlist

This is the review map for every upstream operation. Anything absent is unavailable to the MCP caller.

| App | Approved source routes | Explicit exclusions |
| --- | --- | --- |
| Starboard | `GET /api/discover`, `/api/repos/:id?catalogOnly=1`, `/api/project-preview`, `/api/tools` | private GitHub data, saved projects, recommendations that require owner context, discussions/jobs/admin |
| High Signal | `GET https://api.highsignal.app/data/news`, `/data/records/:id`, `/brief/daily`, `/data/daily`, `/signals/:slug/evidence`, `/entities/:id` | watchlists, private records, review/delivery/admin/ingest/refresh/provider operations |
| TechData | `GET https://data.highsignal.app/api/collections`, `/api/search`, `/api/nomad/places`, `/api/nomad/places/:slug`, public `/api/podcasts/{episodes,people,claims}` lists and exact records, `/api/papers/papers`, `/api/papers/papers/:id`, exact Product Hunt lookup via `/data/ph/publication/products/:shard.json`; Food public catalog `/api/products`, `/api/products/:id`, `/api/recipes` | private data, source ingestion, admin, unbounded exports, Product Hunt search |
| Calorie | `GET /api/mcp/daily`, `/history`, `/foods`, `/cycles` | all `/api/app` mutations; medication and weight tables/fields |
| My Anime List | Native fixed catalog/detail/stats/random and owner-watchlist operations inside `/api/mcp` | every nonregistered route; browser cookie/JWT auth; watchlist mutations |
| Anime List | Anonymous native `/api/mcp` proxy allowlisted to six catalog/detail/stats/random tools | watchlists, tags, account records, credentials, mutations |
| Significant Hobbies | `GET /api/mcp/hobbies`, `/experiences`, `/experiences/:slug`, `/timelines`, `/timelines/:id` | every private feature and any timeline not exactly `PUBLIC` |
| Research Papers | Local `GET /search`, `/papers/:id`, `/similar/:id`, `/hot`, `/sleepers`; public `/paths.json`; fallback `/data/hot.json`, `/data/sleepers.json` | `/rag/query`, PDF delivery, ClickHouse/SQL, ingest, enrichment, jobs, operator routes |
| Setline | `GET /api/mcp/programme`, `/templates`, `/history`, `/history/:id`, `/progress` | `/api/app/state`, execution, programme changes, recommendations/actions, sync, import, account routes |
| SWE Interview Prep | Native OAuth `POST /api/mcp` (learning record and curriculum tools) | product FSRS mastery writes, stored review answers, reference solutions, chats, account records, code execution |
| SaaS Maker | `GET /api/ai` | private Fleet registry, operations, deployments, credentials, owner data |
| Drank | `GET /api/dr?target=<validated-public-hostname>` | provider credentials, private targets, persistence, arbitrary provider calls |

The shared runtime enforces GET, relative fixed paths, configured origins, a 10-second default timeout, at most one retry, a one-megabyte upstream bound, structured output bounds, credential-key redaction, and per-app credentials that are never accepted as tool input.

TechData's public discovery and lookup tools emit first-party App Health usage events after successful
reads. The event contains a fixed operation name and route, a timestamp, and random
delivery identifiers. Queries, source records, and caller identity are excluded.
These server events use a TechData-scoped `APP_HEALTH_TECHDATA_INGEST_KEY` and the
matching `APP_HEALTH_TECHDATA_ENVIRONMENT_ID`. Use a private key scoped to that
environment. When both settings are configured, App Health resolves request monitoring
from that key's own environment scope and receives one request batch. A product-wide
key cannot accept these batches because they omit the environment name.
The monitor declares its requests with `X-Fleet-QA: 1`, which omits those calls from
product-event reporting. Clients can opt out with the same header, so counts are
observed successful calls. Delivery runs outside the tool response and reports
rejected or incomplete receipts with fixed diagnostics.
