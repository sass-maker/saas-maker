import MCP

public enum ToolCatalog {
    private static func schema(_ properties: [String: Value] = [:], required: [String] = []) -> Value {
        .object(["type": "object", "properties": .object(properties), "required": .array(required.map(Value.string)), "additionalProperties": false])
    }
    private static func string(_ description: String) -> Value { .object(["type": "string", "description": .string(description)]) }
    private static func integer(_ minimum: Int, _ maximum: Int, _ fallback: Int) -> Value {
        .object(["type": "integer", "minimum": .int(minimum), "maximum": .int(maximum), "default": .int(fallback)])
    }
    private static func tool(_ name: String, _ description: String, _ input: Value) -> Tool {
        Tool(name: name, description: description, inputSchema: input,
             annotations: .init(readOnlyHint: true, destructiveHint: false, openWorldHint: false))
    }
    private static func activity(_ extra: [String: Value] = [:]) -> Value {
        schema([
            "start": string("ISO 8601 inclusive with timezone. Defaults to local midnight today."),
            "end": string("ISO 8601 exclusive with timezone. Defaults to now. Maximum interval 31 days."),
            "limit": integer(1, 50, 10)
        ].merging(extra) { _, new in new })
    }
    private static let groups: [(name: String, description: String, options: [String: String])] = [
        ("read_activity", "Read activity within the enabled scopes. Supply one option.", [
            "overview": "activity_overview", "browser": "browser_history", "apps": "device_usage"
        ]),
        ("inspect_performance", "Inspect native performance. Supply one option.", [
            "snapshot": "performance_snapshot", "history": "performance_process_history",
            "capture": "performance_capture", "compare": "performance_compare"
        ])
    ]

    public static let tools: [Tool] = {
        let targets = Set(groups.flatMap { $0.options.values })
        return operations.filter { !targets.contains($0.name) } + groups.map { group in
            let fields = group.options.mapValues { target -> Value in
                guard let member = operations.first(where: { $0.name == target }),
                      case .object(var input) = member.inputSchema else { preconditionFailure("Unknown diagnostic operation") }
                input["description"] = .string(member.description ?? target)
                return .object(input)
            }
            return tool(group.name, group.description, .object([
                "type": "object", "properties": .object(fields), "additionalProperties": false,
                "minProperties": .int(1), "maxProperties": .int(1)
            ]))
        }
    }()

    static func resolve(_ name: String, _ args: [String: Value]) throws -> (String, [String: Value]) {
        guard let group = groups.first(where: { $0.name == name }) else { return (name, args) }
        guard args.count == 1, let (key, value) = args.first, let target = group.options[key],
              case .object(let options) = value else { throw DiagnosticError("Supply one supported diagnostic option.") }
        return (target, options)
    }

    static let operations: [Tool] = [
        tool("daddy_capabilities", "Inspect this connection's selected scopes, disclosure mode, limits and four native engines. No app installation or running UI is implied.", schema()),
        tool("smart_cleanup_summary", "Read the last exported DaddyRad storage totals, cleanup categories and history. Check updatedAt and scanning. An empty updatedAt means no scan results yet. Requires --smart-cleanup.", schema()),
        Tool(name: "smart_cleanup_review", description: "Bring DaddyRad to the foreground and request Smart Cleanup review when asked. Never approves or performs cleanup. Requires --smart-cleanup.",
             inputSchema: schema(), annotations: .init(readOnlyHint: false, destructiveHint: false, openWorldHint: false)),
        tool("activity_overview", "Start here for a daily or date-range recap of recorded Mac app time and most visited sites. Reports coverage separately. For live resource use call performance_snapshot.", activity()),
        tool("browser_history", "Find recent HTTP(S) visits across browser profiles or rank domains by visit count. Domain and time only. Requires --browser-history.", activity([
            "domain": string("Exact hostname including its subdomains"),
            "browser": string("Browser ID such as chrome, brave or safari"),
            "view": string("visits (default) or domains"), "offset": integer(0, 5000, 0)
        ])),
        tool("device_usage", "How long were apps used on this Mac? Get ranked apps or recent sessions from macOS /app/usage. Requires --device-usage.", activity([
            "app": string("Case insensitive substring of bundle ID"),
            "view": string("apps (default) or sessions"), "offset": integer(0, 5000, 0)
        ])),
        tool("performance_snapshot", "Read native CPU, memory, thermal and top process evidence. Opaque process tokens persist only in this server session. Names/PIDs require operator opt-in. First CPU rate can be unavailable.", schema(["limit": integer(1, 50, 15)])),
        tool("performance_process_history", "Read up to five minutes of resident-memory trend collected by this server. Gaps and PID reuse break continuity; growth is not proof of a leak. Call snapshots over time first.", schema(["process_token": string("Opaque token returned by performance_snapshot")], required: ["process_token"])),
        tool("performance_capture", "Record 3–120 seconds of native CPU/memory/thermal/workload evidence. Returns a capture ID and existing diagnostic/fan analysis. No processes are changed; fan RPM/GPU are unmeasured.", schema(["seconds": integer(3, 120, 15)])),
        tool("performance_compare", "Compare two retained captures. Reports resource changes and missing evidence. Comparable readings do not prove identical work or that a code change caused improvement.", schema(["before_id": string("Earlier capture ID"), "after_id": string("Later capture ID")], required: ["before_id", "after_id"])),
        tool("context_skills", "Resolve runtime-specific skill exposure and conflicts using ContextCore in operator-selected context roots. Does not return skill bodies, prompts or configuration values; policy is not proof of runtime execution.", schema(["runtime": string("Optional Codex, Claude, Cursor, Devin or Grok"), "offset": integer(0, 5000, 0), "limit": integer(1, 50, 20)])),
        tool("storage_analyze", "Scan metadata within an operator-selected storage root using DiskCore. Classify developer artifacts and project ownership with review consequences. No file bodies, deletion or reclaimable-byte promises. Bounded to 20,000 entries/30 seconds; exceeding a budget returns an error.", schema(["path": string("Absolute existing folder inside a --storage-root"), "limit": integer(1, 50, 20)], required: ["path"])),
        tool("browser_explain_route", "Evaluate supplied RouterConfig with BrowserCore's exact first-match rules. Reports matching-rule precedence, fallback and profile support. Supplied configuration is not verified live app state. No browser stores, history, tabs or automation are accessed.", schema(["url": string("HTTP(S) URL without credentials"), "config": .object(["type": "object", "description": "RouterConfig JSON: enabled, fallback {browser,profile}, rules [{id UUID,pattern,target {browser,profile}}], profiles. Omitted config uses BrowserCore defaults."])], required: ["url"])),
    ]
}
