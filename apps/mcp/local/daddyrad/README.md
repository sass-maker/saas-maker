# DaddyRad MCP

A local stdio MCP server using the four Daddy apps' native core
libraries. Agents get bounded performance evidence, runtime-specific skill
policy, developer-storage classification and exact browser-rule precedence.

The diagnostics run the cores directly without a GUI or security bookmarks.
Optional `--smart-cleanup` enables two local, argument-free tools.
`smart_cleanup_summary` reads the last exported storage totals, categories
and cleanup history from DaddyRad. Check `updatedAt` and `scanning` for freshness.
`smart_cleanup_review` opens the installed app and requests the review screen.
A request does not confirm that the screen was displayed. Neither tool can
select files, change settings or initiate cleanup.

## Build and connect

Source preview: `mcp-v0.3.0`, now maintained as a local MCP Connections
adapter in `sass-maker/saas-maker` under `apps/mcp/local/daddyrad`.
Requires macOS 15+ and Swift 6.1+. SwiftPM fetches the four public native
engines at the exact revisions in `Package.swift` and
[engine-revisions.json](engine-revisions.json); no sibling checkouts are needed.
The MCP Swift SDK remains pinned to 0.12.1. Existing GUI dependencies may be
resolved during planning, but the executable links only the core libraries and
MCP SDK; Sparkle is not linked.

```sh
cd apps/mcp/local/daddyrad
swift build -c release --product daddyrad-mcp
swift build -c release --show-bin-path
```

A Fleet checkout can build and qualify the same adapter against the native modules
in the consolidated Mac workspace. From this adapter directory run
`node scripts/check.mjs --modules /absolute/path/to/Modules`. The check verifies
all four resolved module paths, runs the adapter tests and exercises the release
binary over stdio. Its build directory and lockfile are independent from the
pinned public build. It prints the executable path and preserves MCP client grants.

Append `/daddyrad-mcp` to the absolute directory printed by `--show-bin-path`
and use that executable path as the command in your MCP client. Do not assume
a particular SwiftPM build-directory layout. Replace the example command below
with that path:

```json
{
  "mcpServers": {
    "daddyrad": {
      "command": "/absolute/build/bin/daddyrad-mcp",
      "args": []
    }
  }
}
```

No client configuration is changed by building or running the verification.
Start with `daddy_capabilities`. With no arguments only performance sampling
and supplied browser-rule evaluation are enabled. To enable folder access,
append operator-selected roots to `args`, for example:

```json
[
  "--storage-root", "/Users/you/projects/example",
  "--context-home", "/Users/you",
  "--context-project", "/Users/you/projects/example"
]
```

Storage roots and context project roots are repeatable. Context home is an
explicit selection of known agent locations below that folder, not a whole-home
file-content scan. Projects require a selected context home. Use canonical
paths: broad system roots, dot components, protected paths and symlinks are
rejected (for example use `/private/tmp/...` rather than `/tmp/...`). Roots
cannot be expanded by a tool call. Names, PIDs and process project paths are
omitted unless the operator adds `--include-process-identities` at startup.

## Personal activity

Add `--browser-history` and/or `--device-usage` to a trusted local client’s
startup arguments. These are independent grants. The client can send results
to its model provider. No activity is collected until a tool is called.

Ask for “my day so far”, “when did I visit example.org?” or “which apps
did I use between 9 and 11?” Use ISO 8601 `start` (inclusive) and `end`
(exclusive) with time zones for past windows up to 31 days. The default is
local midnight through now. Detail tools accept `limit` and `offset`.

BrowserCore discovers standard local profiles. Each read covers at most 32
profiles per browser and 50,000 recent records per profile before filters.
Locked Chromium databases up to 128 MiB without a WAL can use a transient
in-memory snapshot that may lag. macOS usage reads up to 50,000 records
from Knowledge. Permissions, OS changes and missing records limit coverage.
Check source counts, `partial` and `unavailable` before inferring inactivity.

## Tools

For a grouped operation, pass one named object. For example, call
`inspect_performance` with `{"snapshot":{"limit":5}}`. Original operation
names remain callable for existing clients.

| Tool or option | Evidence and use |
| --- | --- |
| `daddy_capabilities` | Selected scopes, privacy mode, engines and limits. |
| `smart_cleanup_summary` | Read exported cleanup totals and history with `--smart-cleanup`. |
| `smart_cleanup_review` | Open DaddyRad and request review with `--smart-cleanup`. No cleanup is performed. |
| `read_activity.overview` | Top apps and sites in one time window. |
| `read_activity.browser` | Recent visits or ranked domains, filtered by browser or domain including subdomains. |
| `read_activity.apps` | App totals or sessions by bundle ID, with overlapping intervals counted once in total time. |
| `inspect_performance.snapshot` | Native system CPU/memory/thermal and top processes; default 15, maximum 50. CPU rates may need a second sample. |
| `inspect_performance.history` | Resident-memory trend for a snapshot's opaque process token. Request snapshots every 10–20 seconds; gaps over 30 seconds reset continuity. |
| `inspect_performance.capture` | 3–120 seconds of native sampling with existing diagnostic and fan-investigation analysis. |
| `inspect_performance.compare` | Resource comparison for two retained capture IDs. Measurement comparability does not establish identical work or causation. |
| `context_skills` | Runtime exposure, manual/implicit policy and conflicts. Optional runtime filter and pagination, maximum 50 rows. |
| `storage_analyze` | Metadata classification and project ownership/review consequences inside a selected storage root; maximum 50 findings. |
| `browser_explain_route` | First matching rule, other matching rules, fallback and profile support for supplied `RouterConfig`. |

Example browser tool arguments (the URL is evaluated but not echoed):

```json
{
  "url": "https://docs.example.com/path",
  "config": {
    "enabled": true,
    "fallback": {"browser": "safari", "profile": ""},
    "rules": [{
      "id": "019d0000-0000-7000-8000-000000000001",
      "pattern": "*.example.com",
      "target": {"browser": "chrome", "profile": "Profile 1"}
    }]
  }
}
```

This explains the supplied rules. Installation, profile existence and current
BrowserDaddy settings remain unverified. No browser is launched.

## Bounds and privacy

- Stdout is exclusively MCP JSON; startup errors go to stderr. Closing stdin
  ends the server. No network listener or background installation is created.
- Process tokens are salted per connection and bind PID plus start time.
  History is limited to five minutes / 512 processes. Ten captures are retained
  in memory for the connection. No GUI/session identity is inferred from a
  shared agent host.
- Storage scans stop at 20,000 entries or 30 seconds and report an error when
  exceeded. DiskCore excludes symlink traversal, mounts and protected paths.
  APFS allocation totals are not guaranteed recoverable space.
- Context discovery is contained to selected roots. It may read up to 64 KiB
  per skill definition/policy file to resolve metadata; definitions, skill
  bodies, descriptions and configuration values are not returned. Symlinked
  definitions or policy paths are excluded. Policy is not proof of execution.
- Responses are limited to 128 KiB. Missing observations are unknown. Fan RPM,
  raw temperature and GPU activity are unmeasured.
- No shell, stopping processes, deletion, config writes, provider credentials,
  prompts, command arguments, environment variables, transcripts, page titles,
  full history URLs, tab inspection or browser automation tools are exposed.
- Returned paths/skill names are local evidence that the connected client may
  send to its model provider. Local collection does not make that client private.

## Verify

```sh
node scripts/check.mjs
```

The protocol driver creates disposable roots and checks initialization, listing,
the eight original calls and denied activity calls, two real native captures, policy/classification/routing,
scope and linked-policy denial, scan-budget cancellation, redaction, invalid
requests and EOF shutdown.
It reports point-in-time RSS samples after requests; these are not a continuous
peak or a controlled GUI memory comparison. Tests do not use personal skill
roots, browser stores or user files.

Work is tracked in [SaaS Maker issues](https://github.com/sass-maker/saas-maker/issues).
Historical source: `sarthakagrawal927/chatgpt-memory-insights@3aec2c013ef4638194a1df166d9f5aae7be92244`, `mcp/`
(the repository was named `daddyrad-mcp` at that revision).
The original MIT [license](LICENSE) is preserved.
This preview distributes source and build instructions. It does not distribute
a signed/notarized executable or install an agent-client connection.
