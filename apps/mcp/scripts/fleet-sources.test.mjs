import assert from "node:assert/strict";
import test from "node:test";
import {compare, eligible, records, validate} from "./fleet-sources.mjs";

const project = {id:"example", repositoryUrl:"https://github.com/org/app"};
const rule = {repo:"org/app", connections:{"local/example":"main.py"}, catalogs:["choices.py"]};
const owners = {"local/example":{owner:"org/app"}, "gateway/example":{owner:"org/app"}};
const files = ["main.py","choices.py"].map(path => ({path, oid:"v1", text:""}));

test("requires every project and direct/local owner exactly once", () => {
  validate([project], {example:rule}, owners);
  assert.throws(() => validate([project], {}, owners), /missing/);
  assert.throws(() => validate([], {}, {}), /Missing/);
  assert.throws(() => validate([project], {example:{...rule, connections:{}}}, owners), /Uncovered/);
  assert.throws(() => validate([project], {example:rule}, {"local/example":{owner:"org/other"}}), /invalid/);
  assert.throws(() => validate([project], {example:rule, stale:rule}, owners), /Stale/);
  assert.throws(() => validate([project, {...project,id:"other"}], {example:rule,other:rule}, owners), /duplicate/);
});

test("a project's first server fails even when it has no registered connection", () => {
  const empty = {repo:"org/app",connections:{},catalogs:[]};
  for (const text of ['"tools/list"', 'server.registerTool("new")', '@mcp.tool()', 'fn list_tools()', 'new McpServer()']) {
    const current = records("example",empty,[{path:"feature.ts",text,oid:"v2"}]);
    assert.throws(() => compare(current, records("example",empty,[])), /feature.ts/);
  }
});

test("catalog drift, removal, and duplicate baseline rows fail", () => {
  const before = records("example",rule,files);
  const next = records("example",rule,[files[0],{...files[1],oid:"v2"}]);
  assert.throws(() => compare(next,before), /choices.py v2/);
  assert.throws(() => records("example",rule,files.slice(1)), /missing catalog/);
  assert.throws(() => compare(before,[...before,before[0]]), /Duplicate/);
});

test("unrelated client edits leave protocol references stable", () => {
  const client = text => records("example",rule,[...files,{path:"client.swift",text,oid:text}]);
  compare(client('newLabel\n"tools/list"'),client('label\n"tools/list"'));
  assert.throws(() => compare(client('"tools/call"'),client('"tools/list"')), /client.swift/);
  for (const path of ["tests/server.ts","app.spec.ts","app.test.ts","test_server.py","fixtures/source.rs","dir/Secret.swift"]) assert.equal(eligible(path),false);
  for (const path of ["worker.ts","index.mjs","Main.swift","server.py","tools.rs"]) assert.equal(eligible(path),true);
});

test("source drift stays project-specific and only emits bounded metadata", async () => {
  const {sourceChecks} = await import("./fleet-sources.mjs");
  const {appendSourceChecks} = await import("./collect-local-qualification.mjs");
  const checks = sourceChecks(["one","two"],["one file secret","two same"],["one old","two same"]);
  const receipt = {ok:true,checks:[],summary:{passed:0,failed:0,skipped:0,total:0}};
  appendSourceChecks(receipt, checks);
  assert.equal(receipt.ok,false);
  assert.deepEqual(receipt.summary,{passed:1,failed:1,skipped:0,total:2});
  assert.deepEqual(checks.map(c=>[c.id,c.status]),[["source-review-one","failed"],["source-review-two","passed"]]);
  assert.ok(!JSON.stringify(receipt).includes("secret"));
});

test("missing sources fail, ordering is irrelevant and capacity keeps the original receipt", async () => {
  const {sourceChecks,checkFleet} = await import("./fleet-sources.mjs");
  const {appendSourceChecks} = await import("./collect-local-qualification.mjs");
  assert.throws(()=>checkFleet(["--public",undefined]), /Use --local/);
  const checks=sourceChecks(["one","two"],["two b","two a"],["one old","two a","two b"]);
  assert.equal(checks[0].errorCode,"source_review_required");
  assert.equal(checks[1].status,"passed");
  const receipt={checks:Array(179).fill({status:"passed"}),localQualification:[{status:"unverified"}],
    summary:{passed:179,failed:0,skipped:0,total:179},ok:true};
  const before=structuredClone(receipt);
  appendSourceChecks(receipt,checks);
  assert.deepEqual(receipt,before);
});
