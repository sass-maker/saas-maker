import AppKit
import Darwin
import MCP

enum SmartCleanup {
    private struct Snapshot: Codable {
        let version: Int
        let updatedAt: String
        let scanning: Bool
        let freeBytes, totalBytes: Int64
        let targetPercent: Int
        let autoEnabled: Bool
        let categories: [Category]
        let history: [Entry]

        struct Category: Codable {
            let id, title: String
            let bytes, count, readyBytes: Int64
            let status: String
        }

        struct Entry: Codable {
            let date: String
            let changeBytes, items: Int64
        }
    }

    static func summary(home: URL = FileManager.default.homeDirectoryForCurrentUser) throws -> Value {
        let file = home.appendingPathComponent("Library/Application Support/daddyrad/SmartCleanup/summary.json")
        let fd = open(file.path, O_RDONLY | O_NOFOLLOW_ANY | O_NONBLOCK | O_CLOEXEC)
        if fd < 0, errno == ENOENT {
            return ["available": false, "reason": "No snapshot yet. Open Smart Cleanup in DaddyRad."]
        }
        let failure = DiagnosticError("Smart Cleanup snapshot unavailable or invalid. Refresh it in DaddyRad.")
        guard fd >= 0 else { throw failure }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? handle.close() }
        var info = stat()
        let limit = 128 * 1024
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_uid == getuid(), info.st_nlink == 1, info.st_size <= limit,
              let data = try? handle.read(upToCount: limit + 1), data.count == info.st_size,
              let snapshot = try? JSONDecoder().decode(Snapshot.self, from: data),
              snapshot.version == 1,
              validDate(snapshot.updatedAt) || (snapshot.updatedAt.isEmpty && snapshot.categories.isEmpty),
              snapshot.freeBytes >= 0, snapshot.totalBytes >= snapshot.freeBytes,
              (0...100).contains(snapshot.targetPercent),
              snapshot.history.allSatisfy({ validDate($0.date) && $0.items >= 0 }),
              snapshot.categories.allSatisfy({
                  (titles[$0.id] == $0.title || legacyTitles[$0.id] == $0.title) && ["ready", "review", "protected"].contains($0.status)
                      && $0.count >= 0 && $0.readyBytes >= 0 && $0.bytes >= $0.readyBytes
              }) else { throw failure }
        // Re-encode the typed projection so new app fields cannot leak into MCP.
        return try JSONDecoder().decode(Value.self, from: JSONEncoder().encode(snapshot))
    }

    private static func validDate(_ date: String) -> Bool {
        date.utf8.count <= 40 && date.allSatisfy { "0123456789TZ:.-+".contains($0) }
            && ((try? Date.ISO8601FormatStyle().parse(date)) != nil
                || (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(date)) != nil)
    }

    private static let legacyTitles = ["fleet": "Fleet workspaces", "evidence": "Fleet evidence"]
    private static let titles = [
        "packages": "Package caches", "builds": "Build artifacts", "dependencies": "Installed dependencies",
        "fleet": "Workspaces", "evidence": "AI files", "images": "VM images", "other": "Large files"
    ]

    // DaddyRad registers the review observer in applicationDidFinishLaunching.
    // NSWorkspace may return before a cold launch has reached that point.
    @MainActor
    static func waitForLaunch(timeout: Duration = .seconds(10),
                              status: () -> (finished: Bool, terminated: Bool)) async throws {
        let deadline = ContinuousClock.now.advanced(by: timeout)
        while true {
            try Task.checkCancellation()
            let state = status()
            if state.terminated { throw DiagnosticError("DaddyRad quit during launch.") }
            if state.finished { return }
            guard ContinuousClock.now < deadline else { throw DiagnosticError("DaddyRad launch timed out.") }
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    @MainActor
    static func review() async throws -> Value {
        let app = URL(fileURLWithPath: "/Applications/daddyrad.app")
        let id = "com.significanthobbies.browserdaddy"
        guard Bundle(url: app)?.bundleIdentifier == id,
              let running = try? await NSWorkspace.shared.openApplication(at: app, configuration: .init()),
              running.bundleIdentifier == id else { throw DiagnosticError("Could not open DaddyRad in Applications.") }
        try await waitForLaunch { (running.isFinishedLaunching, running.isTerminated) }
        DistributedNotificationCenter.default().postNotificationName(
            .init("local.fleet.daddyrad.smartCleanupReview"), object: nil, userInfo: nil, deliverImmediately: true)
        return ["reviewRequested": true]
    }
}
