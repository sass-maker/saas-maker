import assert from "node:assert/strict";
import test from "node:test";
import { anchorTools, anchorProduct } from "../private-icloud/anchor.js";
import { anchorCommandTools } from "../private-icloud/anchor-commands.js";
import { CloudKitClient } from "../private-icloud/cloudkit.js";
import type { ICloudSessions } from "../private-icloud/session.js";

const owner = "_apple-user";
const zoneID = { zoneName: "com.apple.coredata.cloudkit.zone", ownerRecordName: owner };
const commandZoneID = { zoneName: "AnchorAgentCommands", ownerRecordName: owner };
const id = "CA1EC3F9-F213-441B-B698-9B6CF5AF5277";
const otherID = "12D56F8B-5AF6-482D-8FE0-A0C43459F73B";
const deviceID = "B6CA8F46-AB93-4440-B421-E62750C282BC";
const generation = "C2E1C1F3-DE30-405C-849B-7F27025A5206";
const sessionID = "4A43436A-D074-4E45-B178-2405D265363E";
const subject = "google-oauth2|fixture";
function context() {
  const client = new CloudKitClient(anchorProduct, "fixture-api", "fixture-token", async () => {});
  return { subject, sessions: { withSession: async (_subject: string, run: (client: CloudKitClient, owner: string) => Promise<object>) => run(client, owner) } as unknown as ICloudSessions };
}
function field(value: string | number | null) { return { value }; }
function response(data: object) { return Response.json(data, { headers: { "X-Apple-CloudKit-Web-Auth-Token": "rotated" } }); }

test("capabilities follow the activated product groups and write gate", async t => {
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.ok(url.pathname.endsWith("zones/list"));
    return response({ zones: [{ zoneID }, { zoneID: commandZoneID }] });
  });
  const ctx = { ...context(), writesEnabled: true, qualificationGroups: new Set<string>() };
  const normal = await anchorTools.anchor_get_capabilities.call(ctx, {}) as { writableTypes: string[]; nativeCommandReads: boolean; nativeCommands: boolean; nativeCommandZoneReady: boolean };
  assert.deepEqual(normal.writableTypes, ["savedTag"]);
  assert.equal(normal.nativeCommandReads, false);
  assert.equal(normal.nativeCommands, false);
  assert.equal(normal.nativeCommandZoneReady, false);
  ctx.qualificationGroups.add("anchor-metadata");
  const metadata = await anchorTools.anchor_get_capabilities.call(ctx, {}) as { writableTypes: string[]; writeActions: string[]; nativeCommands: boolean };
  assert.deepEqual(metadata.writableTypes, ["savedTag", "project", "goal"]);
  assert.ok(metadata.writeActions.includes("change_symbol"));
  assert.equal(metadata.nativeCommands, false);
  ctx.qualificationGroups.add("anchor-commands");
  const commands = await anchorTools.anchor_get_capabilities.call(ctx, {}) as { nativeCommandReads: boolean; nativeCommands: boolean; nativeCommandZoneReady: boolean };
  assert.equal(commands.nativeCommandReads, true);
  assert.equal(commands.nativeCommands, true);
  assert.equal(commands.nativeCommandZoneReady, true);
  ctx.writesEnabled = false;
  const read = await anchorTools.anchor_get_capabilities.call(ctx, {}) as { writableTypes: string[]; writeActions: string[]; nativeCommandReads: boolean; nativeCommands: boolean; nativeCommandZoneReady: boolean };
  assert.deepEqual(read.writableTypes, []);
  assert.deepEqual(read.writeActions, []);
  assert.equal(read.nativeCommandReads, true);
  assert.equal(read.nativeCommands, false);
  assert.equal(read.nativeCommandZoneReady, true);
});

test("project and goal create, retry and versioned archive preserve native record identity and exclude private fields", async t => {
  const records = new Map<string, Record<string, any>>();
  let version = 0;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.pathname.endsWith("changes/zone")) {
      assert.equal(body.zones[0].zoneID.zoneName, zoneID.zoneName);
      const recordType = body.zones[0].desiredRecordTypes[0];
      assert.ok(!body.zones[0].desiredKeys.some((key: string) => /notes|keywords|hourlyRate|currencyCode/i.test(key)));
      return response({ zones: [{ zoneID, moreComing: false, records: [...records.values()].filter(row => row.recordType === recordType) }] });
    }
    assert.ok(url.pathname.endsWith("records/modify"));
    assert.equal(body.atomic, true);
    const operation = body.operations[0];
    assert.ok(!operation.desiredKeys.some((key: string) => /notes|keywords|hourlyRate|currencyCode/i.test(key)));
    const old = records.get(operation.record.recordName);
    if (operation.operationType === "create") {
      assert.ok(!old);
      assert.notEqual(operation.record.recordName, id);
      assert.equal(operation.record.fields.CD_notes.value, "");
    } else {
      assert.ok(old);
      assert.equal(operation.record.recordChangeTag, old.recordChangeTag);
      assert.ok(!Object.hasOwn(operation.record.fields, "CD_notes"));
    }
    const row = { ...operation.record, zoneID, recordChangeTag: String(++version), fields: { ...old?.fields, ...operation.record.fields, CD_notes: field("private"), CD_keywords: field("private-keywords") } };
    records.set(row.recordName, row);
    return response({ records: [row] });
  });
  const ctx = context();
  const project = await anchorTools.anchor_create_project.call(ctx, { id, name: "Fixture", confirm: true });
  assert.deepEqual(await anchorTools.anchor_create_project.call(ctx, { id, name: "Fixture", confirm: true }), project);
  await assert.rejects(anchorTools.anchor_create_project.call(ctx, { id: otherID, name: "fixture", confirm: true }), { code: "conflict" });
  await assert.rejects(anchorTools.anchor_create_goal.call(ctx, { id, title: "Fixture", notes: "private", confirm: true }));
  const goal = await anchorTools.anchor_create_goal.call(ctx, { id, title: "Fixture", symbolName: "target", confirm: true });
  assert.equal(records.size, 2);
  assert.ok(!JSON.stringify([project, goal]).includes("private"));
  await assert.rejects(anchorTools.anchor_update_project.call(ctx, { id, expectedVersion: "stale", archived: true, confirm: true }), { code: "conflict" });
  const archived = await anchorTools.anchor_update_project.call(ctx, { id, expectedVersion: "1", archived: true, confirm: true }) as { data: { archivedAt: string; name: string } };
  assert.equal(archived.data.name, "Fixture");
  assert.ok(archived.data.archivedAt);
  const changed = await anchorTools.anchor_update_goal.call(ctx, { id, expectedVersion: "2", title: "Revised", confirm: true }) as { data: { title: string } };
  assert.equal(changed.data.title, "Revised");
});

test("native command queues once, validates exact device state, hides arguments and waits for matching receipt", async t => {
  const records = new Map<string, Record<string, any>>();
  const device = { recordName: `device-${deviceID}`, recordType: "AnchorAgentDevice", recordChangeTag: "1", zoneID: commandZoneID, fields: {
    deviceID: field(deviceID), platform: field("macOS"), consentGeneration: field(generation), observedAt: field(Date.now()), activeSessionID: field(null), sessionState: field("idle"), capturePresented: field(0), enabled: field(1), capabilitiesJSON: field(JSON.stringify(["start_focus", "pause_focus", "create_block"])),
  } };
  records.set(device.recordName, device);
  let creates = 0;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.pathname.endsWith("records/lookup")) {
      assert.equal(body.zoneID.zoneName, commandZoneID.zoneName);
      const { recordName } = body.records[0];
      return response({ records: [records.get(recordName) ?? { recordName, serverErrorCode: "NOT_FOUND" }] });
    }
    if (url.pathname.endsWith("changes/zone")) {
      assert.equal(body.zones[0].zoneID.zoneName, commandZoneID.zoneName);
      return response({ zones: [{ zoneID: commandZoneID, moreComing: false, records: [device] }] });
    }
    assert.ok(url.pathname.endsWith("records/modify"));
    assert.equal(body.atomic, true);
    const operation = body.operations[0];
    assert.equal(operation.operationType, "create");
    assert.equal(operation.record.recordType, "AnchorAgentCommand");
    assert.equal(operation.record.fields.consentGeneration.value, generation);
    const row = { ...operation.record, zoneID: commandZoneID, recordChangeTag: "2" };
    records.set(row.recordName, row); creates++;
    return response({ records: [row] });
  });
  const ctx = context();
  const devices = await anchorCommandTools.anchor_list_devices.call(ctx, {}) as { items: Array<{ id: string; online: boolean }> };
  assert.ok(!JSON.stringify(devices).includes(generation));
  assert.equal(devices.items[0]?.id, deviceID);
  assert.equal(devices.items[0]?.online, true);
  const request = { id, targetDeviceID: deviceID, expectedSessionID: null, action: "start_focus", args: { intent: "owner supplied", minutes: 10 }, confirm: true };
  await assert.rejects(anchorCommandTools.anchor_queue_command.call(ctx, { ...request, action: "copy_day", args: { sourceDay: "2026-12-20T00:00:00Z", targetDay: "2026-12-21T00:00:00Z", timeZone: "UTC", entryIDs: Array(500).fill(otherID) } }), { code: "invalid_input" });
  await assert.rejects(anchorCommandTools.anchor_queue_command.call(ctx, { ...request, args: { ...request.args, notes: "private" } }));
  await assert.rejects(anchorCommandTools.anchor_queue_command.call(ctx, { ...request, expectedSessionID: sessionID }), { code: "invalid_input" });
  for (const reason of ["completed", "abandoned"]) {
    await assert.rejects(anchorCommandTools.anchor_queue_command.call(ctx, { ...request, action: "end_focus", expectedSessionID: sessionID, args: { reason } }));
  }
  const created = await anchorCommandTools.anchor_queue_command.call(ctx, request);
  assert.equal((created as { applied: boolean | null }).applied, null);
  assert.ok(!JSON.stringify(created).includes("owner supplied"));
  assert.deepEqual(await anchorCommandTools.anchor_queue_command.call(ctx, request), created);
  assert.equal(creates, 1);
  await assert.rejects(anchorCommandTools.anchor_queue_command.call(ctx, { ...request, args: { ...request.args, minutes: 20 } }), { code: "conflict" });
  await assert.rejects(anchorCommandTools.anchor_queue_command.call(ctx, { ...request, id: otherID, action: "pause_focus", expectedSessionID: sessionID, args: {} }), { code: "conflict" });
  for (const state of ["running", "paused"]) {
    device.fields.activeSessionID = field(sessionID);
    device.fields.sessionState = field(state);
    await assert.rejects(anchorCommandTools.anchor_queue_command.call(ctx, { ...request, id: otherID, action: "create_block", args: {
      blockID: otherID, title: "Fixture block", plannedStart: "2026-12-20T12:00:00Z", plannedSeconds: 3600, kind: "focus", flexibility: "flexible",
    } }), { code: "device_busy" });
  }
  device.fields.activeSessionID = field(null);
  device.fields.sessionState = field("idle");
  assert.equal(creates, 1);
  const receipt = { recordName: `receipt-${id}`, recordType: "AnchorAgentReceipt", recordChangeTag: "3", zoneID: commandZoneID, fields: {
    commandID: field(id), targetDeviceID: field(deviceID), consentGeneration: field(otherID), action: field("start_focus"), status: field("applied"), completedAt: field(Date.now()), sessionID: field(sessionID), sessionState: field("running"), capturePresented: field(0),
  } };
  records.set(receipt.recordName, receipt);
  await assert.rejects(anchorCommandTools.anchor_get_command_status.call(ctx, { id }), { code: "invalid_response" });
  receipt.fields.consentGeneration = field(generation);
  const applied = await anchorCommandTools.anchor_get_command_status.call(ctx, { id }) as { applied: boolean; sessionID: string };
  assert.equal(applied.applied, true);
  assert.equal(applied.sessionID, sessionID);
  device.fields.observedAt = field(Date.now() - 91_000);
  await assert.rejects(anchorCommandTools.anchor_queue_command.call(ctx, { ...request, id: otherID }), { code: "device_unavailable" });
  assert.equal(creates, 1);
});
