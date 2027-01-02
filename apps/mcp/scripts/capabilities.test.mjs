import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {HOSTED_ROUTES, routeForActivation} from "../dist/hosted.js";
import {hostedViews} from "../dist/hosted-views.js";
import {checkContracts, checkOwners, contracts, preview, registry, routeCapabilities, stages} from "./capability-registry.mjs";

test("MCP discovery matches the reviewed inventory, including staged options and scopes", () => {
  const approved = readFileSync(new URL("../capabilities.lock", import.meta.url), "utf8").trimEnd().split(/\r?\n/);
  checkContracts(contracts(registry()), approved);
});

test("reject missing, stale, invalid or inconsistent ownership", () => {
  const connections = [{transport:"local", id:"mail", repo:"fleet/mail"}];
  const policy = {"local/mail":{owner:"fleet/mail",dataClass:"sensitive"}};
  checkOwners(connections, policy);
  assert.throws(() => checkOwners(connections, {}), /local\/mail/);
  assert.throws(() => checkOwners([], policy), /Orphan/);
  assert.throws(() => checkOwners(connections, {"local/mail":{owner:"fleet/mail", dataClass:"unknown"}}), /data class/);
  assert.throws(() => checkOwners([{...connections[0], repo:"fleet/other"}], policy), /expected owner/);
});

test("reject reused targets, stale choices, shadowed legacy names and mixed grants", () => {
  const route = HOSTED_ROUTES["/anime-list/mcp"];
  const check = views => routeCapabilities(route, views, "personal");
  const group = choices => ({title:"Find", choices});
  const read = group({anime:"search_anime"});
  assert.throws(() => check({one:read,two:read}), /duplicate search_anime/);
  assert.throws(() => check({one:group({anime:"removed_operation"})}), /unknown operation/);
  assert.throws(() => check({search_manga:read}), /shadows/);
  assert.throws(() => check({one:group({})}), /empty tool/);
  assert.throws(() => check({one:group({anime:"search_anime",edit:"upsert_watchlist_entries"})}), /mixed grants/);
  assert.throws(() => routeCapabilities(route, {}, "public"), /audience/);
});

test("renaming a copy of the same adapter with different prose does not bypass duplicate detection", () => {
  const route = HOSTED_ROUTES["/saas-maker/mcp"];
  const tools = {...route.app.tools};
  // Surfaces and learnings legitimately share one catalog but query different collections.
  routeCapabilities(route, hostedViews(route.id), "public");
  tools.browse_surfaces = {...tools.list_public_surfaces, title:"Browse", description:"New wording"};
  assert.throws(() => routeCapabilities({...route, app:{...route.app, tools}}, {}, "public"),
    /duplicate adapter binding browse_surfaces and list_public_surfaces/);
});

test("new choices, renamed tools, scope changes and silent removals require an explicit diff", () => {
  const records = contracts(registry());
  const operation = records.find(row => row.includes(" -> submit_assessment "));
  for (const change of ["", operation.replace("record_study", "log_study"), operation.replace("+swe-interview-prep.write", "")]) {
    assert.throws(() => checkContracts(records.map(row => row === operation ? change : row), records), /- .*submit_assessment/);
  }
  assert.throws(() => checkContracts([...records, "gateway/test read.new -> new native public base"], records), /\+ .*read.new/);
});

test("scope preview isolates routes and requires every grant, even when showing staged tools", () => {
  const entries = registry();
  const id = "swe-interview-prep";
  const read = id + ".read";
  const write = id + ".write";
  assert.deepEqual(preview(entries,id,[]).tools,{});
  assert.deepEqual(preview(entries,id,[write],true).tools,{});
  assert.ok(preview(entries,id,[read]).tools.review_learning.includes("baseline"));
  assert.equal(preview(entries,id,[read],true).tools.record_study,undefined);
  assert.equal(preview(entries,id,[read,write]).tools.record_study,undefined);
  assert.ok(preview(entries,id,[read,write],true).tools.record_study.includes("assessment"));
  assert.throws(() => preview(entries,id,["anchor.read"]), /unknown scope/);
  assert.throws(() => preview(entries,"personal-apps",[]), /no source catalog/);
  assert.equal(preview(entries,"anime-list-public",[]).tools.get_library,undefined);
  assert.ok(preview(entries,"anime-list",["anime-list.read"]).tools.get_library);
});

test("prepared pass-through cannot graduate with no allowlist", () => {
  const route = HOSTED_ROUTES["/personal-apps/mcp"];
  assert.throws(() => routeCapabilities({...route,productionStatus:undefined},undefined,"personal"), /missing operation/);
});

test("every activation switch exercised by the gateway is included in the staged inventory", () => {
  const seen = new Set();
  for (const route of Object.values(HOSTED_ROUTES)) {
    // Observe the same includes() queries a fully enabled deployment would make.
    const flags = [];
    flags.includes = key => {
      if (key !== route.id) seen.add(key);
      return true;
    };
    routeForActivation(route, flags);
  }
  assert.deepEqual([...seen].sort(), [...stages].sort());
});

test("a disabled write added outside the visible base still changes the contract", () => {
  const route = HOSTED_ROUTES["/swe-interview-prep/mcp"];
  const changed = {...route, toolScopes:{...route.toolScopes, another_save:[route.scope, route.writeScope]}};
  const entry = registry().find(row => row.key === "gateway/" + route.id);
  const bindings = routeCapabilities(changed, hostedViews(route.id), "personal");
  assert.throws(() => checkContracts(contracts([{...entry, bindings}]), contracts([entry])), /another_save .* gated/);
});
