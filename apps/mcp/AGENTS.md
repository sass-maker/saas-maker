# SaaS Maker MCP Connections agent instructions

- The owner authorized explicit Anime List account actions on 2026-11-26.
  They require `anime-list.read` and `anime-list.write`, caller confirmation
  at the product, and release of the companion Worker before gateway activation.
  Preserve Anime List read access when its write binding is disabled.
- The owner authorized direct private iCloud Calorie journal access on 2026-12-19. Its explicit read/write tool scopes require independent Calorie-side delegated consent and account pairing, successful real iCloud qualification, then runtime activation.
- Preserve the other connections' read-only contracts. The owner authorized
  Anchor account data/actions on 2026-11-08. Only its explicit native toolScopes
  allowlist may write, with anchor.read + anchor.write, product-side independent
  authorization and account isolation. No administrative tools, device-private
  fields or shared application credentials. New write routes require explicit
  runtime activation after companion-service and native qualification.
- Do not touch secrets, environment files, Cloudflare configuration, Auth0
  configuration, or production resources unless explicitly requested.
- Production deploys are manual and must use `pnpm run deploy` from a clean,
  synced `main` with green CI at the exact revision.
- Keep public routes anonymous and private routes audience-bound, user-scoped,
  and independently verified by the owning product.
- Run `pnpm check` after source, auth, route, listing, or monitoring changes.
- This independent package lives at `apps/mcp` in `sass-maker/saas-maker`.
  Run `pnpm check` and `pnpm run deploy` from this directory. Deployments require
  the repository's `mcp-ci.yml` workflow at the exact source revision.
- Track operational work in SaaS Maker's GitHub Issues and keep
  `PROJECT_STATUS.md` current when durable product truth changes.

- `local/daddyrad` owns the local Swift stdio connection for the four
  DaddyRad native cores. It is part of MCP Connections, with no hosted route,
  network listener or access to running GUI state. It is read-only by default.
  The optional `--smart-cleanup` grant permits reading the exported summary
  and requesting review in DaddyRad. Never initiate cleanup through MCP.
  Run `pnpm check:daddyrad`
  on macOS for changes to this connection. Keep the exact engine revisions in
  `Package.swift` and `engine-revisions.json` aligned.


## MCP discovery changes

Run `pnpm run capabilities` before adding a tool. Search the existing operations
and options in `capabilities.lock`. Prefer a typed option within an existing
task when authority and effects match. Explain any new top-level name, its
owner, classification and grants in the PR. Include an example of a denied call.
Review the exact contract diff and update only the intended lines. Never
refresh the baseline just to clear a failure. Run `pnpm check` before landing.
See [the review workflow](README.md#review-mcp-capabilities).

Run the [Fleet source check](README.md#check-fleet-sources) for discovery
changes outside the gateway. Review every changed source file against the
prior Git blob, including grouped choices and denied-call tests. Keep
external connection bindings and indirect catalog paths current.
