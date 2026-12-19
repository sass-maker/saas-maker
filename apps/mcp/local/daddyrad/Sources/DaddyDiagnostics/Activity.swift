import BrowserCore
import Darwin
import Foundation
import MCP
import SQLite3

struct ActivityQuery {
    let start: Date
    let end: Date
    let limit: Int
    let offset: Int
    let domain: String?
    let browser: String?
    let app: String?
    let view: String?

    init(_ args: [String: Value], limit: Int, offset: Int, now: Date = Date()) throws {
        func field(_ key: String) throws -> String? {
            guard let value = args[key] else { return nil }
            guard case .string(let text) = value, !text.isEmpty, text.utf8.count <= 255 else {
                throw DiagnosticError("Invalid \(key).")
            }
            return text
        }
        func date(_ key: String, fallback: Date) throws -> Date {
            guard let text = try field(key) else { return fallback }
            guard let value = try? Date(text, strategy: .iso8601) else {
                throw DiagnosticError("Supply ISO 8601 timestamps with timezone.")
            }
            return value
        }
        start = try date("start", fallback: Calendar.current.startOfDay(for: now))
        end = try date("end", fallback: now)
        guard end > start, end.timeIntervalSince(start) <= 31 * 86400 + 3600 else {
            throw DiagnosticError("Choose a positive interval up to 31 days.")
        }
        self.limit = limit
        self.offset = offset
        domain = try field("domain")?.lowercased()
        browser = try field("browser")?.lowercased()
        app = try field("app")?.lowercased()
        view = try field("view")
        if let browser, BrowserKind(rawValue: browser) == nil { throw DiagnosticError("Unknown browser.") }
    }

    func run(_ name: String, config: Configuration) throws -> Value {
        var result: [String: Value] = ["start": .string(start.ISO8601Format()), "end": .string(end.ISO8601Format()),
                                       "timeZone": .string(TimeZone.current.identifier)]
        let overview = name == "activity_overview"
        if name == "browser_history" || overview {
            if config.browserHistory {
                guard view == nil || view == "visits" || view == "domains" else { throw DiagnosticError("Use visits or domains.") }
                result["browserHistory"] = history(roots: BrowserKind.allCases.map { BrowserRoot(kind: $0, url: $0.suggestedRoot) },
                                                   ranked: overview || view == "domains")
            } else if !overview { throw DiagnosticError("Start with --browser-history to enable visits.") }
            else { result["browserHistory"] = "disabled" }
        }
        if name == "device_usage" || overview {
            if config.deviceUsage {
                guard view == nil || view == "apps" || view == "sessions" else { throw DiagnosticError("Use apps or sessions.") }
                let file = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Knowledge/knowledgeC.db")
                result["deviceUsage"] = usage(file)
            } else if !overview { throw DiagnosticError("Start with --device-usage to enable app time.") }
            else { result["deviceUsage"] = "disabled" }
        }
        guard config.deviceUsage || config.browserHistory else { throw DiagnosticError("Enable --device-usage or --browser-history at startup.") }
        return .object(result)
    }

    private func page<T>(_ rows: [T], metadata: [String: Value], render: (T) -> Value) -> Value {
        var result = metadata
        result["rows"] = .array(rows.dropFirst(offset).prefix(limit).map(render))
        result["matchingRows"] = .int(rows.count)
        let next = offset + limit
        result["nextOffset"] = next < rows.count && next <= 5000 ? .int(next) : .null
        return .object(result)
    }

    private struct Visit {
        let host: String
        let browser: String
        let date: Date
    }

    func history(roots: [BrowserRoot], ranked: Bool) -> Value {
        var visits = [Visit]()
        var coverage = [Value]()
        var partial = false
        var profilesRead = 0
        let deadline = ContinuousClock.now + .seconds(5)
        for root in roots where browser == nil || browser == root.kind.rawValue {
            let sources = (try? PathScope.root(root.url.path)) == nil ? [] : BrowserDiscovery.discover(root: root)
            var read = 0
            var snapshots = 0
            for source in sources.prefix(32) {
                let sql: String
                let epoch: Double
                let scale: Double
                switch source.engine {
                case .chromium:
                    sql = "SELECT u.url, v.visit_time FROM visits v JOIN urls u ON u.id=v.url WHERE v.visit_time >= ? AND v.visit_time < ? ORDER BY v.visit_time DESC, v.id DESC"
                    (epoch, scale) = (11644473600, 1e6)
                case .firefox:
                    sql = "SELECT p.url, v.visit_date FROM moz_historyvisits v JOIN moz_places p ON p.id=v.place_id WHERE v.visit_date >= ? AND v.visit_date < ? ORDER BY v.visit_date DESC, v.id DESC"
                    (epoch, scale) = (0, 1e6)
                case .safari:
                    sql = "SELECT i.url, v.visit_time FROM history_visits v JOIN history_items i ON i.id=v.history_item WHERE v.visit_time >= ? AND v.visit_time < ? ORDER BY v.visit_time DESC, v.id DESC"
                    (epoch, scale) = (-978307200, 1)
                }
                let baseline = visits.count
                do {
                    let truncated = try scan(source.path, sql, epoch: epoch, scale: scale, deadline: deadline,
                                             onLock: source.engine == .chromium ? {
                        visits.removeLast(visits.count - baseline)
                        snapshots += 1
                    } : nil) { row in
                        guard let raw = sqlite3_column_text(row, 0),
                              let url = URLComponents(string: String(cString: raw)),
                              ["https", "http"].contains(url.scheme?.lowercased()),
                              url.user == nil, url.password == nil,
                              let host = url.url?.host()?.lowercased(), !host.isEmpty, host.utf8.count <= 253,
                              host.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || ".-:[]".contains($0)) }),
                              domain == nil || host == domain || host.hasSuffix("." + (domain ?? "")) else { return }
                        let time = sqlite3_column_double(row, 1) / scale - epoch
                        visits.append(Visit(host: host, browser: source.browser, date: Date(timeIntervalSince1970: time)))
                    }
                    partial = partial || truncated
                    read += 1
                } catch {
                    visits.removeLast(visits.count - baseline)
                    partial = true
                }
            }
            profilesRead += read
            partial = partial || read < sources.count
            coverage.append(.object(["browser": .string(root.kind.rawValue), "detectedProfiles": .int(sources.count),
                                     "snapshotAttempts": .int(snapshots), "profilesRead": .int(read)]))
        }
        guard profilesRead > 0 else {
            return .object(["sources": .array(coverage), "unavailable": "No readable browser profiles. Check the browser filter, profile location and client permissions."])
        }
        let meta: [String: Value] = ["sources": .array(coverage), "partial": .bool(partial), "visits": .int(visits.count),
            "limits": "Only readable profiles. Undetected sources may be absent or inaccessible. Counts are recorded visits, not dwell time. Locked Chromium snapshots may lag. Partial results omit failed or capped reads."]
        if ranked {
            let groups = Dictionary(grouping: visits, by: \.host).sorted {
                $0.value.count == $1.value.count ? $0.key < $1.key : $0.value.count > $1.value.count
            }
            return page(groups, metadata: meta) { .object(["domain": .string($0.key), "visits": .int($0.value.count)]) }
        }
        return page(visits.sorted { $0.date > $1.date }, metadata: meta) {
            .object(["domain": .string($0.host), "browser": .string($0.browser), "at": .string($0.date.ISO8601Format())])
        }
    }

    private struct Session {
        let id: String
        let from: Date
        let to: Date
    }

    // Rows arrive in descending start order. Count the union, even across apps.
    private func seconds(_ sessions: [Session]) -> Double {
        var coveredThrough = start
        var total = 0.0
        for session in sessions.reversed() where session.to > coveredThrough {
            total += session.to.timeIntervalSince(max(coveredThrough, session.from))
            coveredThrough = session.to
        }
        return total
    }

    func usage(_ file: URL) -> Value {
        let sql = """
            SELECT ZVALUESTRING, ZSTARTDATE, ZENDDATE FROM ZOBJECT
            WHERE ZSTREAMNAME='/app/usage' AND ZENDDATE > ? AND ZSTARTDATE < ?
            ORDER BY ZSTARTDATE DESC, ZENDDATE DESC, ZVALUESTRING
            """
        var sessions = [Session]()
        do {
            let truncated = try scan(file, sql, epoch: -978307200, scale: 1, deadline: .now + .seconds(3)) { row in
                guard let raw = sqlite3_column_text(row, 0) else { return }
                let id = String(cString: raw)
                guard !id.isEmpty, id.utf8.count <= 255,
                      id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || ".-_".contains($0)) }),
                      app.map({ id.lowercased().contains($0) }) ?? true else { return }
                let from = max(start, Date(timeIntervalSinceReferenceDate: sqlite3_column_double(row, 1)))
                let to = min(end, Date(timeIntervalSinceReferenceDate: sqlite3_column_double(row, 2)))
                if to > from { sessions.append(Session(id: id, from: from, to: to)) }
            }
            let meta: [String: Value] = ["recordedSeconds": .double(seconds(sessions)), "partial": .bool(truncated),
                "source": "macOS /app/usage", "limits": "Union of matching recorded intervals. Apps may overlap. Gaps are unknown. This is not an exact Screen Time or attention measurement."]
            if view == "sessions" {
                return page(sessions, metadata: meta) {
                    .object(["app": .string($0.id), "start": .string($0.from.ISO8601Format()),
                             "end": .string($0.to.ISO8601Format()), "seconds": .double($0.to.timeIntervalSince($0.from))])
                }
            }
            let apps = Dictionary(grouping: sessions, by: \.id).mapValues(seconds).sorted {
                $0.value == $1.value ? $0.key < $1.key : $0.value > $1.value
            }
            return page(apps, metadata: meta) { .object(["app": .string($0.key), "seconds": .double($0.value)]) }
        } catch {
            return .object(["unavailable": "Unable to read macOS usage. Check Full Disk Access for the client, database availability and OS compatibility."])
        }
    }

    private struct Stamp: Equatable {
        let device: dev_t
        let inode: ino_t
        let bytes: off_t
        let seconds: time_t
        let nanos: Int

        init(_ info: stat) {
            device = info.st_dev
            inode = info.st_ino
            bytes = info.st_size
            seconds = info.st_ctimespec.tv_sec
            nanos = info.st_ctimespec.tv_nsec
        }
    }

    private func snapshotState(_ file: URL) throws -> [Stamp] {
        let failure = DiagnosticError("History changed during read.")
        var info = stat()
        guard lstat(file.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { throw failure }
        let main = Stamp(info)
        guard lstat(file.path + "-wal", &info) == -1, errno == ENOENT else { throw failure }
        let fd = open(file.path + "-journal", O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        if fd == -1 && errno == ENOENT { return [main] }
        guard fd >= 0 else { throw failure }
        defer { Darwin.close(fd) }
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { throw failure }
        if info.st_size > 0 {
            // SQLite marks the journal before spilling pages. Chromium can
            // retain an invalidated journal with zero magic and page count.
            var header = [UInt8](repeating: 0, count: 12)
            guard Darwin.read(fd, &header, 12) == 12, header.allSatisfy({ $0 == 0 }) else { throw failure }
        }
        return [main, Stamp(info)]
    }

    private func scan(_ file: URL, _ sql: String, epoch: Double, scale: Double,
                      deadline: ContinuousClock.Instant, onLock: (() -> Void)? = nil, consume: (OpaquePointer) -> Void) throws -> Bool {
        let failure = DiagnosticError("Activity source unavailable.")
        guard ContinuousClock.now < deadline else { throw failure }
        for suffix in ["", "-wal", "-shm", "-journal"] {
            _ = try PathScope.require(file.path + suffix, within: [file.deletingLastPathComponent()])
        }
        guard (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { throw failure }
        var handle: OpaquePointer?
        defer { sqlite3_close(handle) }
        guard sqlite3_open_v2(file.path, &handle, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOFOLLOW, nil) == SQLITE_OK else { throw failure }
        let query = sql + " LIMIT 50001"
        do {
            return try read(handle, query, epoch, scale, deadline, consume)
        } catch {
            // Chromium holds an exclusive lock even between writes. Never bypass
            // SQLite locking on a live file or copy private history to disk.
            guard let onLock, sqlite3_errcode(handle) == SQLITE_BUSY,
                  !FileManager.default.fileExists(atPath: file.path + "-wal") else { throw failure }
            onLock()
            let before = try snapshotState(file)
            let count = Int(before[0].bytes)
            guard count > 0, count <= 128 * 1024 * 1024 else { throw failure }
            let fd = open(file.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
            guard fd >= 0 else { throw failure }
            let input = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            defer { try? input.close() }
            var info = stat()
            guard fstat(fd, &info) == 0, Stamp(info) == before[0],
                  var data = try input.read(upToCount: count), data.count == count,
                  try snapshotState(file) == before else { throw failure }
            return try data.withUnsafeMutableBytes { bytes in
                var snapshot: OpaquePointer?
                defer { sqlite3_close(snapshot) }
                guard sqlite3_open(":memory:", &snapshot) == SQLITE_OK,
                      sqlite3_deserialize(snapshot, "main", bytes.bindMemory(to: UInt8.self).baseAddress,
                                          Int64(count), Int64(count), UInt32(SQLITE_DESERIALIZE_READONLY)) == SQLITE_OK
                else { throw failure }
                return try read(snapshot, query, epoch, scale, deadline, consume)
            }
        }
    }

    private func read(_ handle: OpaquePointer?, _ query: String, _ epoch: Double, _ scale: Double,
                      _ deadline: ContinuousClock.Instant, _ consume: (OpaquePointer) -> Void) throws -> Bool {
        let failure = DiagnosticError("Activity source unavailable.")
        sqlite3_limit(handle, SQLITE_LIMIT_LENGTH, 1024 * 1024)
        sqlite3_exec(handle, "PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY", nil, nil, nil)
        var stop = deadline
        return try withUnsafeMutablePointer(to: &stop) { pointer in
            sqlite3_progress_handler(handle, 10000, { context in
                ContinuousClock.now >= context!.assumingMemoryBound(to: ContinuousClock.Instant.self).pointee ? 1 : 0
            }, pointer)
            defer { sqlite3_progress_handler(handle, 0, nil, nil) }
            var statement: OpaquePointer?
            guard sqlite3_prepare_v2(handle, query, -1, &statement, nil) == SQLITE_OK,
                  let statement else { throw failure }
            defer { sqlite3_finalize(statement) }
            sqlite3_bind_double(statement, 1, (start.timeIntervalSince1970 + epoch) * scale)
            sqlite3_bind_double(statement, 2, (end.timeIntervalSince1970 + epoch) * scale)
            for index in 0...50000 {
                switch sqlite3_step(statement) {
                case SQLITE_DONE: return false
                case SQLITE_ROW:
                    if index == 50000 || ContinuousClock.now >= deadline { return true }
                    consume(statement)
                default: throw failure
                }
            }
            return true
        }
    }
}
