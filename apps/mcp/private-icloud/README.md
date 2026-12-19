# Private iCloud MCP framework

One product companion Worker connects an explicitly authorized MCP account to
the user's native private CloudKit database. The public gateway forwards the
delegated bearer and the companion independently verifies its exact audience
and read/write scopes. The companion retains only the encrypted rotating Apple
web credential and pairing metadata in a dedicated D1 database.

## Add an iOS product

1. Register its static product ID, exact container, public companion origin,
   existing MCP audience and delegated scopes in an entrypoint. Use its own
   Worker and D1 binding, Apple CloudKit API identifier, and a random session
   encryption secret. Apply the shared migration in this directory. Never
   copy another product's session or credential.
2. Create an Auth0 first-party authorization-code/PKCE browser client with the
   companion's exact `/icloud/connect/oauth-callback` URL and enable the same
   Google identity connection as its MCP. Configure Apple's Production
   container API identifier with the companion origin and the exact
   `/icloud/connect/apple-callback` URL. Disable Worker invocation logs and
   traces for the query-bearing Apple callback and web-service requests.
3. Define an explicit product adapter with `journalTool`, schemas and semantic
   record operations. For native PersonalSyncKit apps, use their product-owned
   explicit record schema. For managed SwiftData apps, validate the native
   record mapping independently. Project allowlisted fields at the Apple
   request and result boundaries. Treat writes and device commands as separate
   capabilities when native invariants differ.
4. Run the existing MCP CI (which builds the companion and executes the
   shared qualification tests). From clean, exact-main CI use
   `pnpm run deploy -- --private-icloud anchor --ci-run-id <run>` for Anchor.
   Apply its dedicated D1 migration before deployment. Keep adapter writes
   disabled until an authenticated private read is qualified. For a reversible
   native write test, set `ICLOUD_WRITES_ENABLED=qualification` and bind the
   exact tester's OAuth subject as `ICLOUD_QUALIFICATION_SUBJECT`. Only that
   authenticated subject sees write tools and still requires the delegated
   write permission. Enable general writes (`ICLOUD_WRITES_ENABLED=1`) after
   the native client's import and reverse-edit evidence passes.
5. Use product-specific gateway activation flags, then refresh/reconnect the
   existing ChatGPT app. A new `anchor.icloud.write` permission (distinct from
   the legacy `anchor.write` grant) and explicit operation confirmation are
   required for Anchor mutations. Provision this scope before write activation.

## Anchor boundary

Anchor already has a SwiftData-owned private zone
`com.apple.coredata.cloudkit.zone`. The native Mac exported schema confirmed
separate CloudKit record names and native UUIDs, so record lookups resolve the
native identity and updates use the actual CloudKit version.

The adapter projects tags, goals, projects, planned blocks, focus sessions and
distraction classifications without private distraction text, private notes
payloads, learned keywords or integration identifiers. The first write
candidate is SavedTag create, rename, recolor, archive/restore. Existing native
focus and planner state machines own timer/session mutations and relational
planner operations; those require separate qualification. Restrict qualification
to the authorized tester until native import and reverse-edit evidence establishes parity.

Anchor's new route uses separate read and write activation markers; its earlier
Hub write flag cannot activate the companion. Calorie's already-qualified
private connection retains its deployed product-owned Worker and session store.
A future migration to this framework should preserve its verified account and
read/write contracts, with a staged token migration or explicit reconnect.
