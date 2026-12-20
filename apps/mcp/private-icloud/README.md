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
   encryption secret. Apply the shared migrations in this directory. Never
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
   `pnpm run deploy -- --private-icloud <product> --ci-run-id <run>` with
   `anchor` or `calorie`.
   Apply its dedicated D1 migrations before deployment. Keep adapter writes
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

## Session lifetime and reconnection

Apple web authentication tokens are single-use. Each successful round trip
returns a replacement. [Apple documents](https://developer.apple.com/library/archive/documentation/DataManagement/Conceptual/CloudKitWebServicesReference/SettingUpWebServices.html)
a default 30-minute lifetime and two weeks if the person chooses Keep me signed
in during Apple sign-in. The option is explained before pairing. Periodic
reauthentication can still be required. An interrupted request without a valid
replacement is ambiguous, so reconnect through `connect_icloud` instead of
reusing the old credential. A malformed response with a valid replacement
header preserves the new credential, while returning the operation error.

`get_icloud_connection` reports the existing pairing/lease state,
`lastTokenUpdatedAt`, `disconnectedAt`, and `disconnectReason`. These record the
last persisted rotation or disconnect event, and are scoped to the authorized
subject. It does not contact Apple or verify whether the current token has
expired. Pre-migration events have unknown history; do not infer Apple expiry
from those records. Apply `0002_session_diagnostics.sql` before releasing this
source. It adds nullable metadata only and preserves existing session pins.

The native [CKFetchWebAuthTokenOperation](https://developer.apple.com/documentation/cloudkit/ckfetchwebauthtokenoperation)
can request a fresh token from the logged-in app's private database. A future
native refresh feature requires explicit device enrollment, a revocable device
key, exact product and subject binding, and verification of each returned Apple
owner against the pinned account before replacing the encrypted session.
Refresh depends on native app execution and Apple's authorization; iOS cannot
guarantee an always-available background refresh. No automatic native renewal
is implemented by the current web companion.

## Anchor boundary

Anchor already has a SwiftData-owned private zone
`com.apple.coredata.cloudkit.zone`. The native Mac exported schema confirmed
separate CloudKit record names and native UUIDs, so record lookups resolve the
native identity and updates use the actual CloudKit version.

The adapter projects tags, goals, projects, planned blocks, schedule templates,
focus sessions and distraction classifications using approved scalar fields.
Saved-tag create, rename, recolor, archive and restore have passed native
qualification. Project and goal metadata are now owner-only qualification
candidates. They use deterministic native record names for creates, native UUIDs
and optimistic CloudKit record versions. Existing native focus and planner
state machines own timer/session mutations and relational planner operations.
The command adapter queues a confirmed action to an opted-in native device,
validates its consent generation and active session, and reports applied only
for a matching terminal device receipt.

An additional capability uses `qualificationTool` with a named group. Both
its listing and invocation at the companion require the exact configured
`ICLOUD_QUALIFICATION_SUBJECT` and an enabled `ICLOUD_QUALIFICATION_GROUPS`
entry, independent of general write mode. Writes also require delegated
`anchor.icloud.write` and explicit confirmation. The companion currently has
`anchor-metadata` and the gateway has `anchor-icloud-metadata`; general saved-tag
writes stay enabled. Keep `anchor-commands` and `anchor-icloud-commands` disabled
until the production CloudKit schema and installed native opt-in, command
execution and receipt are qualified. Complete the native import, reverse edit
and archive/restore evidence before broader metadata activation. The earlier
Hub write marker cannot activate these groups.

## Calorie boundary

Calorie can switch to its dedicated companion using the separate
`calorie-icloud-shared` marker alongside `calorie-icloud-read`. The existing
`calorie` write marker and `calorie.write` scope still govern its journal writes.

Calorie uses its PersonalSyncKit-owned private `Sync` zone and `MirrorRecord`
payload. The companion retains the eleven original record schemas, optimistic
version checks, tombstones, saved-food atomic writes, daily summaries, fasting
windows and existing MCP tool/result contracts. Its status also supports an
explicit live journal check. Confirmed record creation can bootstrap an absent
native zone after verifying the paired private account.

Calorie's configuration requires its own browser client ID as a runtime binding,
alongside the API token, encryption secret and qualification subject. Provision
the verified first-party client before exact-main deployment. The deployment
guard rejects missing required bindings.

The old product Worker used stripped Google subjects and a different encryption
key derivation. Migrate only exact subject/Apple-owner pins, normalized to full
`google-oauth2|…` subjects. Initialize encrypted tokens to NULL and require
fresh Apple authorization to the same pinned owner. The legacy route remains
available before the shared activation marker is enabled. A new product must
use its own CloudKit API token and session encryption secret.

The stable companion browser URL `/icloud/disconnect` lets a user verify their
Google identity and explicitly revoke the corresponding stored Apple session.
This uses a separate, signed and expiring PKCE challenge and browser cookie.
Only a verified Google identity creates a revocation row. Its confirmation is
consumed atomically with the revocation, and a busy lease allows retry on the
same page. It neither creates nor cancels MCP pairing tickets until a verified
user confirms revocation. The ticketed
`request_icloud_disconnect` tool also works with read consent.
