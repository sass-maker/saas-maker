import BrowserCore
@testable import DaddyDiagnostics
import Foundation
import MCP
import SQLite3
import XCTest

extension DiagnosticsTests {
    private func withStore(_ name: String, sql: String, test: (URL, ActivityQuery) throws -> Void) throws {
        let root = URL(fileURLWithPath: FileManager.default.homeDirectoryForCurrentUser.path).appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = root.appendingPathComponent(name)
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(file.path, &db), SQLITE_OK)
        XCTAssertEqual(sqlite3_exec(db, sql, nil, nil, nil), SQLITE_OK)
        sqlite3_close(db)
        let query = try ActivityQuery(["start": "2001-01-01T00:00:10Z", "end": "2001-01-01T00:01:00Z",
                                       "domain": "example.org"], limit: 1, offset: 0)
        try test(file, query)
    }

    func testUsageClipsBothEndsAndUnionsOverlap() throws {
        try withStore("knowledgeC.db", sql: """
            CREATE TABLE ZOBJECT(ZSTREAMNAME, ZVALUESTRING, ZSTARTDATE REAL, ZENDDATE REAL);
            INSERT INTO ZOBJECT VALUES ('/app/usage','a',0,30),('/app/usage','a',20,40),
              ('/app/usage','b',35,65),('/other','ignored',0,60),('/app/usage','outside',60,90);
            """) { file, query in
            guard case .object(let usage) = query.usage(file) else { return XCTFail() }
            XCTAssertEqual(usage["recordedSeconds"], .double(50))
            XCTAssertEqual(usage["rows"], [.object(["app": "a", "seconds": .double(30)])])
            XCTAssertEqual(usage["nextOffset"], 1)
            XCTAssertEqual(usage["matchingRows"], 2)
            try FileManager.default.createSymbolicLink(atPath: file.path + "-wal", withDestinationPath: file.path)
            guard case .object(let blocked) = query.usage(file) else { return XCTFail() }
            XCTAssertNotNil(blocked["unavailable"])
        }
    }

    func testNestedSessionsKeepTheOuterEnd() throws {
        try withStore("knowledgeC.db", sql: """
            CREATE TABLE ZOBJECT(ZSTREAMNAME, ZVALUESTRING, ZSTARTDATE REAL, ZENDDATE REAL);
            INSERT INTO ZOBJECT VALUES ('/app/usage','a',10,50),('/app/usage','a',30,40),
              ('/app/usage','b',32,35),('/app/usage','b',55,60);
            """) { file, query in
            guard case .object(let usage) = query.usage(file) else { return XCTFail() }
            XCTAssertEqual(usage["recordedSeconds"], .double(45))
            XCTAssertEqual(usage["rows"], [.object(["app": "a", "seconds": .double(40)])])
        }
    }

    func testVisitsFilterRedactAndRespectEnd() throws {
        try withStore("History.db", sql: """
            CREATE TABLE history_items(id INTEGER, url TEXT);
            CREATE TABLE history_visits(id INTEGER, history_item INTEGER, visit_time REAL);
            INSERT INTO history_items VALUES (1,'https://sub.example.org/private?q=secret#hash'),
              (2,'https://badexample.org'),(3,'https://user:pass@example.org'),(4,'file://example.org/private');
            INSERT INTO history_visits VALUES (1,1,10),(2,2,15),(3,3,20),(4,4,30),(5,1,60);
            """) { file, query in
            let root = BrowserRoot(kind: .safari, url: file.deletingLastPathComponent())
            guard case .object(let result) = query.history(roots: [root], ranked: false) else { return XCTFail() }
            XCTAssertEqual(result["rows"], [.object(["domain": "sub.example.org", "browser": "safari", "at": "2001-01-01T00:00:10Z"])])
            XCTAssertEqual(result["visits"], 1)
        }
    }

    func testLockedChromiumProfile() throws {
        try withStore("History", sql: """
            CREATE TABLE urls(id INTEGER, url TEXT);
            CREATE TABLE visits(id INTEGER, url INTEGER, visit_time INTEGER);
            INSERT INTO urls VALUES (1,'https://example.org/private');
            INSERT INTO visits VALUES (1,1,12622780820000000);
            """) { file, query in
            var lock: OpaquePointer?
            XCTAssertEqual(sqlite3_open(file.path, &lock), SQLITE_OK)
            defer { sqlite3_close(lock) }
            XCTAssertEqual(sqlite3_exec(lock, "BEGIN EXCLUSIVE", nil, nil, nil), SQLITE_OK)
            let root = BrowserRoot(kind: .chrome, url: file.deletingLastPathComponent())
            guard case .object(let result) = query.history(roots: [root], ranked: true) else { return XCTFail() }
            XCTAssertEqual(result["rows"], [.object(["domain": "example.org", "visits": 1])])
            XCTAssertEqual(result["partial"], false)

            XCTAssertEqual(sqlite3_exec(lock, "UPDATE urls SET url='https://pending.example.org'", nil, nil, nil), SQLITE_OK)
            XCTAssertEqual(sqlite3_db_cacheflush(lock), SQLITE_OK)
            guard case .object(let writing) = query.history(roots: [root], ranked: true) else { return XCTFail() }
            XCTAssertNotNil(writing["unavailable"])
            XCTAssertNil(writing["rows"])
            XCTAssertEqual(sqlite3_exec(lock, "ROLLBACK", nil, nil, nil), SQLITE_OK)
            guard case .object(let restored) = query.history(roots: [root], ranked: true) else { return XCTFail() }
            XCTAssertEqual(restored["rows"], result["rows"])
        }
    }

    func testActivityRequiresSeparateGrantsAndBoundedArguments() async throws {
        let service = Diagnostics(configuration: try Configuration.parse(["--device-usage"]))
        for (name, args) in [("browser_history", [String: Value]()), ("device_usage", ["view": "unknown"]),
                             ("device_usage", ["start": "2001-01-01T00:00:00Z", "end": "2002-01-01T00:00:00Z"]),
                             ("device_usage", ["path": "/tmp"]) ] {
            let result = await service.call(name, arguments: args)
            XCTAssertEqual(result.isError, true)
        }
    }
}
