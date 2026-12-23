# Private iCloud MCP framework

One product companion Worker connects an explicitly authorized MCP account to
the user's native private CloudKit database. The public gateway forwards the
delegated bearer and the companion independently verifies its exact audience
and read/write scopes. The companion retains only the encrypted rotating Apple
web credential, pairing metadata and authorized device public keys in a dedicated D1 database.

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
   traces for the query-bearing Apple callback and web-service requests. The
   deploy guard requires explicit `observability.enabled`,
   `observability.logs.enabled` and `observability.traces.enabled` false.
   Cloudflare may omit the disabled invocation-log preference from remote
   metadata, so Calorie omits that nested preference while all collection
   remains disabled. The strict configuration comparison remains enabled.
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
   Apply its dedicated D1 migrations before deployment. The companion release
   command checks for pending or unverifiable migrations before upload. Keep adapter writes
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

## Native-device-assisted renewal

The native [CKFetchWebAuthTokenOperation](https://developer.apple.com/documentation/cloudkit/ckfetchwebauthtokenoperation)
requests a short-lived web credential for a specific CloudKit API identifier
from the signed-in user's private database. The companion supports explicit
native enrollment and verifies every fresh credential against the already
pinned Apple owner before replacing the encrypted session. The client keeps a
non-migrating device signing key, an enrollment ID and its dedicated API
identifier in device-local Keychain storage. Revoking one device removes its
renewal authorization. Disconnecting the entire iCloud connection removes
all enrolled devices and pending enrollments along with the pinned session.

### Provision and qualify a product

- Apply `0004_native_devices.sql` before deploying any companion built from
  this source, including browser-only deployments. The companion deploy guard
  checks the tracked migration history before uploading. The additive migration defaults every existing credential to
  its browser API identifier and preserves the existing encrypted bytes. Apply
  `0005_native_attempt_diagnostics.sql` before deploying the native failure
  diagnostics. It records only the terminal outcome of a verified native
  attempt, its timestamp, HTTP status and fixed Apple error/response categories.
  No raw Apple messages, request bodies or credentials are retained.
- Create a separate CloudKit Production API identifier for the same product
  container, allowing its exact companion origin. Bind it as
  `ICLOUD_NATIVE_API_TOKEN`. The existing browser API identifier
  `CLOUDKIT_API_TOKEN` remains separate. Native enrollment delivers only the
  dedicated API identifier to the authorized device.
- Set `ICLOUD_DEVICE_RENEWAL_ENABLED=qualification`, keeping the exact
  `ICLOUD_QUALIFICATION_SUBJECT` binding. The product must also have its
  delegated write consent and existing journal write activation. Enable
  `<product>-icloud-renewal` in the gateway only after the companion and
  corresponding native client are ready to qualify.
- In the MCP generate an enrollment ticket with
  `begin_icloud_device_enrollment({confirm:true})`. In the native app, explicitly
  consent to device-assisted renewal and enter the ticket. Verify the fresh
  credential against the same private database, subsequent MCP read and
  confirmed write, foreground/manual renewal, multiple-device contention,
  browser fallback, account change and revocation. Test eligible background
  execution on real devices before reporting it as verified.
- Apple can refuse private database access for a device-issued web token even
  when the native operation succeeds. An exact private database refusal stops
  further native enrollment and renewal for the verified product/OAuth
  connection that authorized the device attempt. Apple did not identify the
  owner of the refused credential, so the refusal does not prove its identity.
  The existing browser authorization and device revocation remain available.
  Use `connect_icloud` for fresh browser authorization to the same pinned Apple
  Account. Apply migration `0006_native_browser_required.sql` before deploying
  this gate. A browser reconnect retains it; explicit full account disconnect
  removes the entire connection, including the gate.
- Set the mode to `1` after qualification. Mode `0` disables new enrollments
  and renewals while allowing device revocation. Existing browser pairing
  remains available. A changed native API identifier requires re-enrollment. Retain the binding
  while existing device-sourced sessions are in use. If the binding becomes
  unavailable, those sessions report the reason and can be connected again
  through the existing browser flow.

### Native protocol

All requests are HTTPS JSON POSTs to the product's exact companion origin
under `/icloud/device`. Every response is non-cacheable. Keep credentials in
the request body and keep request/response logging disabled.

| Path | Request | Success response |
| --- | --- | --- |
| `/enroll/start` | `ticket, publicKey, name` | `deviceId, challenge, expiresAt, serverNow, apiToken` |
| `/enroll/finish` | `ticket, deviceId, challenge, webToken, signature` | `deviceId, renewedAt` |
| `/challenge` | `deviceId, purpose` | `challenge, expiresAt, serverNow` |
| `/renew` | `deviceId, challenge, webToken, signature` | `renewedAt` |
| `/revoke` | `deviceId, challenge, signature` | `revoked` |

Ticket and device ID are 64 lowercase hex characters. Public key is unpadded
base64url X9.63 uncompressed P-256 (65 bytes), and signature is unpadded
base64url raw ECDSA P1363 (64 bytes) using SHA-256. Sign the UTF-8 fields below
separated by exactly one LF, without a trailing LF.

```text
fleet-icloud-device-v1
<product ID>
<enroll|renew|revoke>
<device ID>
<opaque challenge>
<SHA-256 of UTF-8 token (empty UTF-8 string for revoke), lowercase hex>
```

Dates are UTC ISO 8601. The response's serverNow and expiresAt express TTL independently
of the device's wall clock. The MCP ticket expires in ten minutes, and repeating
enrollment start with its same key and name returns the existing challenge.
Renewal and revocation challenges expire in five minutes and are signed by
the server without a database write. The one-time renewal proof is consumed
atomically with acquiring the existing session lease. A busy response leaves
the challenge available. After an Apple verification attempt, use a fresh
challenge and a newly fetched Apple credential. The initial failed enrollment
requires a new ticket. A lost successful enrollment response can be recovered
by requesting a renewal challenge with the device's stored ID and signing key.
While an enrollment is pending or holds an active lease, challenge requests return busy.
If the first response was lost, retain its pending device identity until the
ticket expiry plus the maximum 60-second lease, because a delayed finish may
still complete before that deadline.

The companion uses the dedicated API identifier to verify the fresh token's
Apple owner. It preserves a previously idle credential if verification fails. An expired
prior lease makes its credential ambiguous, so reclaiming that lease discards
the old credential and records the interrupted operation. The companion stores
only the verified rotated credential under the session lease, and uses the
matching identifier for subsequent CloudKit operations. A signed-out or
different Apple Account cannot replace the pin. A revoked or unknown device
cannot renew. The user may always revoke all access through the existing
browser account-verification flow.

Foreground app activation and an explicit native refresh action can request
renewal. iOS background execution is discretionary and Apple token issuance
depends on native account and network availability. A disconnected device
may still require explicit browser reauthentication.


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
`anchor.icloud.write` and explicit confirmation. The companion enables
`anchor-metadata` and `anchor-commands` for the exact qualification subject,
and the gateway exposes their independent markers.
General saved-tag writes stay enabled. The installed native device must opt in
and report a fresh heartbeat before a command can be targeted. Broader command
activation requires verified native command execution and the matching receipt.
Complete the native import, reverse edit and archive/restore evidence before
broader metadata activation. The earlier
Hub write marker cannot activate these groups.

## Calorie boundary

Calorie's hosted connector uses its dedicated companion as its sole upstream.
The `calorie` write marker and `calorie.write` scope govern journal writes,
and the companion restricts them to its exact qualification subject. Without
the write marker, the same companion provides read access and browser pairing.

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
fresh Apple authorization to the same pinned owner. The historical product
Worker and D1 data remain available to direct consumers and for deliberate
gateway rollback. A new product must use its own CloudKit API token and
session encryption secret.

The stable companion browser URL `/icloud/disconnect` lets a user verify their
Google identity and explicitly revoke the corresponding stored Apple session.
This uses a separate, signed and expiring PKCE challenge and browser cookie.
Only a verified Google identity creates a revocation row. Its confirmation is
consumed atomically with the revocation, and a busy lease allows retry on the
same page. It neither creates nor cancels MCP pairing tickets until a verified
user confirms revocation. The ticketed
`request_icloud_disconnect` tool also works with read consent.

## Native device execution

Device execution is a separate consent and key from native web-token renewal.
The companion verifies the native-issued web token only using the product's
Production public `users/caller` endpoint and compares its returned record name
with the existing exact Apple owner pin. A non-discoverable caller may supply
only the documented `lookupInfo.userRecordName`. If both forms supply record
names they must match exactly. Names, email addresses and phone numbers never
serve as proof. The owner-only qualification can select the documented legacy
public `users/current` endpoint with `ICLOUD_EXECUTION_IDENTITY_ENDPOINT=current`
when a real `users/caller` response fails its documented identity-list contract.
This alternate endpoint accepts only its documented top-level record name and
still compares it with the exact pin. Each attempt calls just one endpoint with a
fresh token. Anchor and Calorie owner qualification currently select `current`
after independent real `caller` response-contract failures; the default remains `caller`. It discards both that token and any
rotated token. The native app uses its own private CloudKit or SwiftData APIs
for all journal operations. Browser sessions remain independent.

Apply additive migrations `0007_device_execution.sql` and
`0008_execution_identity_diagnostics.sql` before this companion release. The
last verified enrollment attempt retains only a terminal category, timestamp,
Apple HTTP status and bounded error/response-shape classification. The exact
owning subject can read that diagnostic in `get_device_execution_status`.
Tokens, response bodies and Apple record names are never recorded as diagnostics. Enable `ICLOUD_DEVICE_EXECUTION_ENABLED=qualification` and the gateway
`<product>-icloud-execution` marker for the exact qualification subject. The
matching native app must explicitly consent and enter a ticket from
`begin_device_execution_enrollment`. The separate gateway
`<product>-icloud-execution-jobs` marker exposes the owner's job catalogue
while companion dispatch stays disabled; verify the refreshed connector's
schemas and disabled call in this stage. After the product's real signed
heartbeat and catalogue qualify, enable its companion
`ICLOUD_EXECUTION_JOBS_ENABLED=qualification`. Anchor also requires its
existing command qualification group. The companion jobs flag governs both explicit and
Calorie's automatic pre-dispatch fallback. The gateway jobs marker exposes
explicit job actions. Read-only job status remains available whenever the
identity marker is active, including during a staged rollout or jobs rollback.
No general device execution mode is enabled. Anchor and Calorie owner-only
jobs are activated after each independent real native public-current identity,
signed heartbeat and actual connector catalogue/disabled-call qualification.

The HTTPS JSON POST endpoints under `/icloud/execution` use the same enrollment
start/finish fields as native renewal. Execution challenges accept the purpose
`poll`, `complete` or `revoke`. Signed calls contain `deviceId`, `challenge`,
`payload` (a JSON string), and the P-256 P1363 signature. Sign exactly the UTF-8
fields separated by LF, with no trailing LF:

```text
fleet-icloud-execution-v1
{product}
{purpose}
{deviceId}
{challenge}
{lowercase SHA-256 hex of payload}
```

Enrollment uses purpose `enroll` and the raw web token in place of the JSON
payload. Poll sends `{capabilities:[...]}` and returns `serverNow` and `job`
(null or `{jobId,claimId,tool,argsJSON,expiresAt}`). Complete sends
`{jobId,claimId,resultJSON}`, where the result JSON string is a typed outcome
with state `read`, `applied`, `rejected`, or `indeterminate`. A successful read
or applied outcome carries the validated product result object as a JSON
string. Rejected and indeterminate outcomes contain a bounded safe error code.
The revoke payload is `{}`. Challenges are stateless and purpose-bound until
consumed by an authenticated signed call; consumed challenges cannot replay.

Only one execution identity is enrolled per product/account during qualification.
Jobs target a recently seen device advertising the exact supported capability.
The app must be open and connected; neither the connector nor this protocol
promises continuous iOS background execution. An expired unclaimed request is
rejected and may be submitted again. An expired claimed mutation is
indeterminate, and a matching late receipt can resolve it within retention.
A claimed job is never reassigned. After an exact signed terminal rejection
with Calorie's noncommitted `consent_changed` and no result, a new explicit
request may queue with the same arguments.
The original job/claim/receipt remains terminal and is never reassigned.
Applied, indeterminate and other rejected operations remain deduplicated.
Exact signed receipt retries are idempotent.
A signed claim with invalid receipt data returns `execution_result_rejected`
(422); the app may report an indeterminate outcome. Expired claim retention
returns `execution_job_expired` (410). Args and receipts are encrypted with a
separate product-bound key and associated job identity, erased after at most
32 minutes from issue plus the periodic cleanup interval, and replaced by a
bounded 24-hour metadata/idempotency tombstone. Revocation erases payloads and
prevents further claims; a previously claimed operation may have run.

Calorie initially supports direct or device-mediated exact saved-food and
food-entry reads, creates, updates, deletes and atomic saved-food logging.
Automatic fallback occurs only before a direct request is dispatched and the
browser credential is absent. A failed direct write is never automatically
retried on a device. The explicit `calorie_execute_device_tool` exercises the
same constrained device queue during owner qualification even with browser
pairing available. Anchor initially supports `anchor_get_native_state`,
`anchor_get_native_plan_block`, and `anchor_execute_command` using its existing
native command rules. `get_device_execution_status` reports reachability and
capabilities separately from direct iCloud connection. Poll
`get_device_execution_job` for the actual read or applied receipt. A queued
request alone is not proof of a mutation.

## Calorie explicitly consented hosted journal mode

This integration is dormant until the Calorie product's private
`CalorieHostedJournalEntrypoint` private Worker entrypoint, fresh isolated hosted record database,
native migration/sync release, and privacy qualification are ready. The
companion expects a named `CALORIE_HOSTED_JOURNAL` service binding to that
entrypoint of the planned separate `calorie-hosted-journal` Worker (its default HTTP handler rejects public requests). `CALORIE_HOSTED_JOURNAL_ENABLED=qualification` limits enrollment and
hosted operations to the existing independently configured qualification
subject. The gateway marker `calorie-hosted-journal` exposes setup/status and
revocation tools under the existing `calorie.read` / `calorie.write` OAuth
scopes. Hosted-only `set_daily_context` atomically replaces the selected local day's
weight and note and the global cycle context. `set_routine_check_in` sets an
explicit desired completion state for one routine/day. Both retain a stable
request ID, require delegated writable consent and confirmation, and are
available only after a hosted authority has been selected. The direct iCloud
and device execution routes never receive these actions.

The private product service binding and gateway marker are tracked for the owner qualification. Release the gateway catalogue first, while the companion remains paused at its previous deployed version. Release the companion separately with `CALORIE_HOSTED_JOURNAL_ENABLED=qualification` only after the native build is available for enrollment. No migration happens until the owner explicitly confirms the same Apple Account and hosted migration in the native app.

The durable per-product/subject/Apple-owner authority fence is independent of
the revocable iCloud session. A one-time MCP setup ticket, explicit native
consent, separate device-only P-256 key, and fresh native Apple public current
user proof must match the existing private iCloud owner pin. Fence admission
and deletion of the old credential/session (including its dependent legacy
device enrollments and jobs) happen together, only if no direct lease or
unresolved claimed operation exists. D1 triggers prohibit a stale companion
version from recreating a session against an active fence. The original
CloudKit journal is untouched. An interrupted migration stays fenced.

The product service alone validates, stages, activates, versions and commits
hosted journal records in its new authority. Native migration uses bounded
signed calls via `/icloud/hosted/`: `enroll/start`, `enroll/finish`,
`challenge`, `status`, `stage`, `activate`, `commit`, `changes`, `abort`,
`revoke`, `erase`, `authorize-mcp`. The enrollment signature payload is the fresh Apple web token;
other action signatures hash the exact UTF-8 JSON payload string. The signature
message has newline-separated domain (`fleet-icloud-hosted-v1`), product,
action, device ID, challenge and lowercase SHA-256 payload hash. The Apple
token and any rotation are discarded after public identity verification. A
stateless, finite-life HMAC challenge is purpose/device bound; only a valid
signature can consume a unique replay entry. Product mutation revisions and
request IDs remain authoritative. A lost prepare/activation response can be
recovered via signed status. Explicit abort is accepted only for the exact
cancelled staging epoch confirmed by the product; then the original exact
subject and Apple pin may be freshly paired. Active hosted mode never
automatically reverts to old data.

The original scoped MCP journal operations continue under the server-selected
authority. Hosted requests go by the private service binding with the original
delegated bearer, exact pin-derived owner fingerprint and current authority
epoch/consent revision; the owning product independently verifies the token,
scope, consent and commit state. The response keeps the existing record
envelope with hosted provenance and explicit `commitState=read|applied` for
actual product receipts. Hosted tool data is bounded to 300 KB so the shared
gateway's 1 MB duplicated JSON/text envelope limit is respected. A failed or uncertain hosted call never dispatches
through CloudKit, the retired legacy product journal, or a native job. The
existing iCloud-only experience remains available for accounts without a
hosted fence.

A fresh explicitly confirmed device recovery code and new proof may replace
the single native grant for the current staging or active authority. The same
epoch remains authoritative; a staging replacement can resume or explicitly
abort the migration. A durable pending replacement survives a lost RPC
acknowledgement; the private product `reauthorizeNative` CAS changes the
native revision, so the prior key cannot commit on the new grant. Native and
MCP revocation remain separate from hosted storage authority. Device recovery
does not restore revoked MCP consent. Hosted migration, upload, offline sync,
legacy endpoint fencing, export/deletion and the physical powered-off
acceptance must be independently qualified before production activation
(Calorie issue [#148](https://github.com/Significant-Hobbies/calorie/issues/148)).

Explicit native erasure requires the current grant, confirmation and the exact
exported sequence/count/digest of all current record keys including tombstones.
The product atomically validates the manifest and freezes the authority with
both native and MCP consent revoked. Exact frozen replay uses the original
grant revision; the durable companion fence remains hosted permanently, so
erasure cannot restore the archived iCloud source. Native export/local-only
recovery and the privacy UI must be qualified before enabling erasure.

An expressly revoked MCP grant can be re-enabled from the active signed native
replica with explicit confirmation and exact current consent revision. The
product's new consent revision invalidates earlier grants at commit. A lost
authorization acknowledgement can replay only its original revision. It never
reopens a frozen or staging authority or substitutes for delegated OAuth scopes.

## Anchor native parity and hosted authority boundary

The staged Anchor native parity catalogue keeps the existing direct command
and device execution tool names. A second explicit owner qualification group,
`anchor-command-parity`, permits the newly typed actions and safe reads; the
gateway marker `anchor-icloud-native-parity` exposes the corresponding new
read tool names. No runtime marker or group is activated here. The companion
accepts older and newer native device capability receipts, and checks signed
heartbeat capability markers at enqueue and again before delivering expanded
actions. A downgraded device receives no incompatible mutation. A definite
server rejection before delivery preserves the terminal job and releases its
operation key for a fresh explicit request. Native CloudKit command targeting
continues to require the target's exact action capability.

The safe Anchor record schemas in `anchor-native-policy.ts` are closed typed
projections of native planner/history data and may also serve the future
product-owned hosted journal. They never accept arbitrary SwiftData or
continuity payloads, private reflection or disruption notes, free-text
checklist values, blocker reasons, learned keywords, raw behavior profiles,
or integration identifiers. Live timer/capture controls stay actual
device-mediated actions. New hosted planner mutations require their matching
native domain validation, optimistic version and protected-delete semantics;
no broad generic record-write route is implied by this schema work.

An eventual Anchor hosted authority needs isolated per-product storage and
keys, exact existing verified Google/Apple-owner binding, explicit native
migration and a durable fence before snapshot/activation. Anchor Mac and
iPhone are independent replicas: each must have a separate device-bound
signing key, product authority epoch plus per-device native grant revision,
independent change cursor and persistent outbox. Enrollment adds a replica
after explicit fresh owner proof; replacement/revocation must affect only the
explicitly selected grant. The durable product store must compare the current
grant revision at commit, and a device-specific command must explicitly
target a reachable consented device when multiple replicas exist. A hosted
mode cannot reopen legacy CloudKit by implicit fallback. The native app must
preserve private local-only fields while applying typed projection updates,
and protect deletes that could discard private local notes. Product service
binding, hosted authority migration, multi-replica protocol and real
qualification are separate release dependencies; this native parity change
does not register or activate an Anchor hosted store.


### Anchor hosted authority (staged, disabled)

Anchor uses one product authority with separate verified Mac/iPhone replica
grants. The generic hosted signature domain includes product and container.
Each native request obtains a short-lived challenge, signs the exact UTF-8
payload, and consumes its replay digest only after verification. The product
service verifies the current per-device membership and owner-wide revision
atomically when it commits. Adding a device and replacing a selected device
are separate explicit consent flows. Revoking one replica leaves the hosted
journal and other grants intact.

Anchor's gateway always targets the private companion, with read-only
private iCloud tools when qualification markers are absent. The old
personal-platform sharing endpoint is no longer a gateway fallback.

The hosted companion is dormant until the named isolated product service,
the private `ANCHOR_LEGACY_FENCE` endpoint, the native builds, and the exact
owner qualification are verified. The existing original scoped bearer
reserves an opaque legacy tenant intent without exposing its old account ID.
Fresh native Apple proof then fences the old iCloud session; the exact
legacy tenant must also be durably fenced before product preparation.
Authoritatively cancelled staging releases that exact legacy intent.
Expired and superseded setup tickets discard only unselected reservations
through a durable retry outbox; a discard cannot release a selected fence.
Active or frozen hosted authorities keep the fences. The separate `anchor-hosted-journal` gateway marker allows the
hosted catalogue. The companion `ANCHOR_HOSTED_JOURNAL_ENABLED=qualification`
setting restricts enrollment to the existing verified owner. Release the
private product first, then the gateway catalogue, then the companion.
Before starting enrollment, verify the production private annotation schema
and quiesce the owner's existing native devices. Additive migrations 0009
and 0010 are required before deploying the new companion.
A successful native fresh Apple proof durably fences old iCloud leases and
queued execution before staging. Hosted planner/history and logical timer
actions use the selected product authority. Physical device effects, private
notes, and private integration identifiers are outside this hosted protocol.

Quarterly Goals and recurring occurrence suppression use the same selected
hosted authority. Quarterly goal metadata, explicit links to structured
Three Things or checklist items, and the review preference have dedicated
versioned records; goal lifecycle generations prevent deleted assignments
from reviving. Remembered normalized-title rules, private-only checklist
links, learned keywords and provider identities remain within native encrypted
iCloud. Native-derived activity labels carry exact source and goal-basis
versions. The weekly review distinguishes missing and stale labels and
counts overlapping elapsed time once. Category drift is derived only from
approved structured schedule and recorded-time fields.

Recurring exclusions preserve the original local occurrence day independently
of template revisions. A confirmed hosted deletion writes the exact block
tombstone together with a safe occurrence or standalone removal marker;
provider event keys are never accepted. The new record types can be staged
with the exact source manifest, and after activation their changes use
versioned semantic requests. The signed native-only attribution action
is excluded from the MCP tool schema.
