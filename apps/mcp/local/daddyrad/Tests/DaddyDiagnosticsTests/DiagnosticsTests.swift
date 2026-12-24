import Foundation
import MCP
import PerformanceCore
@testable import DaddyDiagnostics
import XCTest

final class DiagnosticsTests: XCTestCase {
    func testStartupScopeRejectsImplicitHomeBroadRootsAndSymlinks() throws {
        XCTAssertThrowsError(try Configuration.parse(["--context-project", "/tmp"]))
        XCTAssertThrowsError(try Configuration.parse(["--storage-root", "/"]))
        XCTAssertThrowsError(try Configuration.parse(["--storage-root", "/Users"]))
        XCTAssertThrowsError(try Configuration.parse(["--storage-root"]))
        let temporary = FileManager.default.temporaryDirectory.path
        let canonical = temporary.hasPrefix("/var/") ? "/private" + temporary : temporary
        let root = URL(fileURLWithPath: canonical).appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let outside = root.deletingLastPathComponent().appendingPathComponent("outside")
        let alias = root.appendingPathComponent("escape")
        try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: root.deletingLastPathComponent())
        XCTAssertEqual(try PathScope.require(root.appendingPathComponent("safe").path, within: [root]).lastPathComponent, "safe")
        XCTAssertThrowsError(try PathScope.require(outside.path, within: [root]))
        XCTAssertThrowsError(try PathScope.require(root.path + "/../outside", within: [root]))
        XCTAssertThrowsError(try PathScope.require(alias.appendingPathComponent("outside").path, within: [root]))
        XCTAssertThrowsError(try PathScope.root(alias.path))
        XCTAssertThrowsError(try PathScope.require(root.appendingPathComponent(".env.production").path, within: [root]))
        XCTAssertThrowsError(try PathScope.require(root.appendingPathComponent(".ssh/config").path, within: [root]))
    }

    func testDeniedToolsAndScopesReturnToolErrorsWithoutFallbackReads() async {
        let service = Diagnostics(configuration: Configuration())
        for (name, args) in [("run_shell", ["command": Value.string("anything")]),
                             ("context_skills", [:]), ("storage_analyze", ["path": Value.string("/Users")]),
                             ("performance_snapshot", ["limit": Value.int(1000)]),
                             ("daddy_capabilities", ["unknown": Value.bool(true)])] {
            let result = await service.call(name, arguments: args)
            XCTAssertEqual(result.isError, true)
        }
    }

    func testRoutingKeepsFirstMatchAndDisabledFallbackAndDoesNotEchoQueries() async throws {
        let service = Diagnostics(configuration: Configuration())
        let rules: Value = .array([
            .object(["id": .string(UUID().uuidString), "pattern": "example.com", "target": .object(["browser": "chrome", "profile": "Profile 1"])]),
            .object(["id": .string(UUID().uuidString), "pattern": "*.example.com", "target": .object(["browser": "safari", "profile": ""])]),
        ])
        var cfg: [String: Value] = ["enabled": true, "rules": rules, "fallback": .object(["browser": "safari", "profile": ""])]
        let result = await service.call("browser_explain_route", arguments: ["url": "https://sub.example.com/path?private_query=hidden", "config": .object(cfg)])
        XCTAssertEqual(result.isError, false)
        let data = try JSONEncoder().encode(result)
        XCTAssertFalse(String(decoding: data, as: UTF8.self).contains("private_query"))
        guard case .object(let payload) = result.structuredContent, case .object(let target) = payload["target"] else { return XCTFail("Missing routing result") }
        XCTAssertEqual(payload["matchedRuleIndex"], .int(0))
        XCTAssertEqual(payload["otherMatchingRuleIndices"], .array([.int(1)]))
        XCTAssertEqual(target["browser"], "chrome")
        cfg["enabled"] = false
        let disabled = await service.call("browser_explain_route", arguments: ["url": "https://example.com", "config": .object(cfg)])
        guard case .object(let fallback) = disabled.structuredContent else { return XCTFail("Missing fallback") }
        XCTAssertEqual(fallback["usesFallback"], true)
        XCTAssertEqual(fallback["matchedRuleIndex"], .null)
        for url in ["file:///private/file", "https://user:secret@example.com", "javascript:alert(1)"] {
            let result = await service.call("browser_explain_route", arguments: ["url": .string(url)])
            XCTAssertEqual(result.isError, true)
        }
    }

    func testCaptureProjectionDoesNotLeakContributorIdentityWithoutOptIn() async throws {
        let start = Date(timeIntervalSince1970: 0)
        let capture = DiagnosticCapture(startedAt: start, endedAt: start.addingTimeInterval(12), samples: (0..<12).map { index in
            SystemSample(timestamp: start.addingTimeInterval(Double(index)), usedCPUCores: 3, memoryHeadroomRatio: 0.5,
                swapUsedBytes: 0, diskFreeBytes: nil, thermal: .nominal, processes: [],
                workloads: [.init(id: "process:12345:67890:private-project", name: "Private contributor · PID 12345", association: "sensitive association", cpuCores: 2, processCount: 3)])
        }, isFixture: true)
        let privateService = Diagnostics(configuration: Configuration())
        let first = await privateService.captureSummary(id: "fixture", capture: capture)
        let second = await privateService.captureSummary(id: "fixture", capture: capture)
        XCTAssertEqual(first, second)
        let text = String(decoding: try JSONEncoder().encode(first), as: UTF8.self)
        for identity in ["12345", "67890", "Private contributor", "private-project", "sensitive association"] { XCTAssertFalse(text.contains(identity)) }
        var optedIn = Configuration(); optedIn.includeProcessIdentities = true
        let disclosed = await Diagnostics(configuration: optedIn).captureSummary(id: "fixture", capture: capture)
        XCTAssertTrue(String(decoding: try JSONEncoder().encode(disclosed), as: UTF8.self).contains("Private contributor"))
    }
}

extension DiagnosticsTests {
    @MainActor
    func testCleanupReviewWaitsForColdLaunchAndFailsClosed() async throws {
        var polls = 0
        try await SmartCleanup.waitForLaunch {
            polls += 1
            return (polls > 1, false)
        }
        XCTAssertEqual(polls, 2)
        try await SmartCleanup.waitForLaunch(timeout: .zero) { (true, false) }
        for state in [(false, false), (true, true)] {
            do {
                try await SmartCleanup.waitForLaunch(timeout: .zero) { state }
                XCTFail("Review must not proceed after timeout or termination")
            } catch is DiagnosticError {}
        }
    }

    func testCleanupGrantAndFixedArguments() async throws {
        let config = try Configuration.parse(["--browser-history", "--device-usage", "--smart-cleanup"])
        XCTAssertTrue(config.smartCleanup && config.deviceUsage && config.browserHistory)
        for name in ["smart_cleanup_summary", "smart_cleanup_review"] {
            let denied = await Diagnostics(configuration: .init()).call(name)
            XCTAssertEqual(denied.isError, true)
            let override = await Diagnostics(configuration: config).call(name, arguments: ["path": "/"])
            XCTAssertEqual(override.isError, true)
        }
    }

    func testCleanupSummaryProjectionAndFileSafety() throws {
        let fm = FileManager.default
        let home = URL(fileURLWithPath: "/private/tmp").appendingPathComponent(UUID().uuidString)
        let folder = home.appendingPathComponent("Library/Application Support/daddyrad/SmartCleanup")
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: home) }
        guard case .object(let missing) = try SmartCleanup.summary(home: home) else { return XCTFail() }
        XCTAssertEqual(missing["available"], false)
        let file = folder.appendingPathComponent("summary.json")
        let fixture = """
        {"version":1,"updatedAt":"2026-12-21T00:00:00Z","scanning":false,"freeBytes":5,"totalBytes":10,
        "targetPercent":20,"autoEnabled":false,"path":"/private",
        "categories":[{"id":"fleet","title":"Fleet workspaces","status":"ready","bytes":3,"readyBytes":2,"count":1,"path":"/private"}],
        "history":[{"date":"2026-12-20T00:00:00.123Z","changeBytes":-1,"items":1}]}
        """
        try Data(fixture.utf8).write(to: file)
        guard case .object(let data) = try SmartCleanup.summary(home: home) else { return XCTFail() }
        XCTAssertEqual(data["totalBytes"], 10)
        XCTAssertFalse(String(describing: data).contains("private"))
        for (id, title) in [("fleet", "Workspaces"), ("evidence", "AI files"), ("evidence", "Fleet evidence")] {
            let renamed = fixture.replacingOccurrences(of: "fleet", with: id)
                .replacingOccurrences(of: "Fleet workspaces", with: title)
            try Data(renamed.utf8).write(to: file)
            XCTAssertNoThrow(try SmartCleanup.summary(home: home))
        }
        try Data(fixture.replacingOccurrences(of: "Fleet workspaces", with: "AI files").utf8).write(to: file)
        XCTAssertThrowsError(try SmartCleanup.summary(home: home))
        let firstLaunch = fixture.replacingOccurrences(of: "2026-12-21T00:00:00Z", with: "")
        let capacityOnly = firstLaunch.replacingOccurrences(of: #""categories":\[.*\]"#, with: #""categories":[]"#, options: .regularExpression)
        try Data(capacityOnly.utf8).write(to: file)
        guard case .object(let capacity) = try SmartCleanup.summary(home: home) else { return XCTFail() }
        XCTAssertEqual(capacity["updatedAt"], "")
        XCTAssertEqual(capacity["freeBytes"], 5)
        for invalid in [firstLaunch, "{}", fixture.replacingOccurrences(of: "ready", with: "/private"), String(repeating: "a", count: 131073)] {
            try Data(invalid.utf8).write(to: file)
            XCTAssertThrowsError(try SmartCleanup.summary(home: home))
        }
        let outside = home.appendingPathComponent("outside")
        try fm.moveItem(at: file, to: outside)
        try Data(fixture.utf8).write(to: outside)
        try fm.createSymbolicLink(at: file, withDestinationURL: outside)
        XCTAssertThrowsError(try SmartCleanup.summary(home: home))
    }
}
