import { z } from "zod";
import type { ExecutionToolSpec } from "./execution.js";
import { asObject, asObjects, checkCloudKitError, CloudKitError, type CloudKitClient, type CloudObject } from "./cloudkit.js";
import { journalTool, qualificationTool } from "./worker.js";
import { anchorParityActionArgs, anchorParityCapability, anchorParityGroup, anchorParityTools } from "./anchor-native-policy.js";

const commandZone = { zoneName: "AnchorAgentCommands" };
const uuid = z.uuid();
const timestamp = z.iso.datetime({ offset: true });
const title = z.string().trim().min(1).max(240);
const kind = z.enum(["focus", "routine", "commitment", "rest", "enjoyment"]);
const flexibility = z.enum(["fixed", "flexible", "optional"]);
const plannedSeconds = z.number().int().min(60).max(86_400);
const timeZone = z.string().min(1).max(100).refine(value => {
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
});
const deviceSessionState = z.enum(["idle", "running", "paused"]);
const receiptSessionState = z.enum(["idle", "running", "paused", "finished"]);
const errorCode = z.enum(["invalid_arguments", "consent_changed", "expired", "session_state_changed", "unsaved_local_edits", "reference_missing", "record_changed", "protected_record", "save_failed", "execution_unconfirmed"]);
const baseActions = z.enum(["start_focus", "pause_focus", "resume_focus", "extend_focus", "end_focus", "capture_distraction", "dismiss_capture", "copy_day", "materialize_day", "reconcile_template", "create_block", "update_block", "delete_block", "create_template", "update_template", "archive_template"]);
const baseActionArgs = {
  start_focus: z.strictObject({ intent: title, minutes: z.number().int().min(0).max(1440), goalID: uuid.optional(), projectID: uuid.optional(), planBlockID: uuid.optional(), tagIDStrings: z.array(uuid).max(50).optional() }),
  pause_focus: z.strictObject({}),
  resume_focus: z.strictObject({}),
  extend_focus: z.strictObject({ minutes: z.number().int().min(1).max(1440) }),
  end_focus: z.strictObject({ reason: z.literal("endedEarly").optional() }),
  capture_distraction: z.strictObject({}),
  dismiss_capture: z.strictObject({}),
  copy_day: z.strictObject({ sourceDay: timestamp, targetDay: timestamp, timeZone, entryIDs: z.array(uuid).max(500).optional() }),
  materialize_day: z.strictObject({ day: timestamp, timeZone }),
  reconcile_template: z.strictObject({ templateID: uuid, expectedUpdatedAt: timestamp, from: timestamp, timeZone }),
  create_block: z.strictObject({ blockID: uuid, title, plannedStart: timestamp, plannedSeconds, kind, flexibility, projectID: uuid.nullable().optional() }),
  update_block: z.strictObject({ blockID: uuid, expectedUpdatedAt: timestamp, title, plannedStart: timestamp, plannedSeconds, kind, flexibility, projectID: uuid.nullable().optional() }),
  delete_block: z.strictObject({ blockID: uuid, expectedUpdatedAt: timestamp }),
  create_template: z.strictObject({ templateID: uuid, title, startMinutesFromMidnight: z.number().int().min(0).max(1439), plannedSeconds, weekdayMask: z.number().int().min(0).max(127), kind, flexibility, projectID: uuid.nullable().optional(), day: timestamp, timeZone }),
  update_template: z.strictObject({ templateID: uuid, expectedUpdatedAt: timestamp, title, startMinutesFromMidnight: z.number().int().min(0).max(1439), plannedSeconds, weekdayMask: z.number().int().min(0).max(127), kind, flexibility, projectID: uuid.nullable().optional(), timeZone }),
  archive_template: z.strictObject({ templateID: uuid, expectedUpdatedAt: timestamp, timeZone }),
};
const actionArgs = { ...baseActionArgs, ...anchorParityActionArgs };
const actions = z.enum([...baseActions.options, ...Object.keys(anchorParityActionArgs) as (keyof typeof anchorParityActionArgs)[]]);
const commandInput = z.strictObject({ id: uuid, targetDeviceID: uuid, expectedSessionID: uuid.nullable(), expiresInSeconds: z.number().int().min(15).max(300).default(120), confirm: z.literal(true) });
const queuedAction = <K extends keyof typeof actionArgs>(action: K) => commandInput.extend({ action: z.literal(action), args: actionArgs[action] });
const baseQueueInput = z.discriminatedUnion("action", [queuedAction("start_focus"), queuedAction("pause_focus"), queuedAction("resume_focus"), queuedAction("extend_focus"), queuedAction("end_focus"), queuedAction("capture_distraction"), queuedAction("dismiss_capture"), queuedAction("copy_day"), queuedAction("materialize_day"), queuedAction("reconcile_template"), queuedAction("create_block"), queuedAction("update_block"), queuedAction("delete_block"), queuedAction("create_template"), queuedAction("update_template"), queuedAction("archive_template")]);
const queueInput = z.discriminatedUnion("action", [
  ...baseQueueInput.options,
  ...Object.keys(anchorParityActionArgs).map(action => queuedAction(action as keyof typeof anchorParityActionArgs)),
]);
type Action = z.infer<typeof actions>;
const activeFocusActions = new Set<Action>(["pause_focus", "resume_focus", "extend_focus", "end_focus", "capture_distraction", "dismiss_capture"]);

const recordTypes = { device: "AnchorAgentDevice", command: "AnchorAgentCommand", receipt: "AnchorAgentReceipt" } as const;
type RecordKind = keyof typeof recordTypes;
const fields = {
  device: ["deviceID", "platform", "consentGeneration", "observedAt", "activeSessionID", "sessionState", "capturePresented", "capabilitiesJSON", "enabled"],
  command: ["commandID", "targetDeviceID", "consentGeneration", "action", "issuedAt", "expiresAt", "expectedSessionID", "argsJSON", "status", "claimedAt"],
  receipt: ["commandID", "targetDeviceID", "consentGeneration", "action", "status", "completedAt", "sessionID", "sessionState", "capturePresented", "resultJSON", "errorCode"],
};

function invalidRecord() { return new CloudKitError("invalid_response", "Anchor returned an unexpected device command record."); }
function validateZone(value: unknown, owner: string) {
  const zone = asObject(value);
  if (zone.zoneName !== commandZone.zoneName || (zone.ownerRecordName !== undefined && zone.ownerRecordName !== owner)) throw invalidRecord();
}
function rawField(row: CloudObject, name: string): unknown {
  const field = asObject(row.fields)[name];
  return field == null ? null : asObject(field).value ?? null;
}
function parseField<T>(row: CloudObject, name: string, schema: z.ZodType<T>): T {
  const result = schema.safeParse(rawField(row, name));
  if (!result.success) throw invalidRecord();
  return result.data;
}
function identifier(row: CloudObject, name: string) { return parseField(row, name, uuid).toUpperCase(); }
function optionalID(row: CloudObject, name: string) { return parseField(row, name, uuid.nullable())?.toUpperCase() ?? null; }
function date(row: CloudObject, name: string) {
  const milliseconds = parseField(row, name, z.number().int().min(0).max(8_640_000_000_000_000));
  return new Date(milliseconds).toISOString();
}
function optionalDate(row: CloudObject, name: string) {
  return rawField(row, name) === null ? null : date(row, name);
}
function boolean(row: CloudObject, name: string) { return parseField(row, name, z.literal(0).or(z.literal(1))) === 1; }
function jsonField<T>(row: CloudObject, name: string, schema: z.ZodType<T>, maxLength = 30_000): T {
  const value = parseField(row, name, z.string().max(maxLength));
  try { return schema.parse(JSON.parse(value)); } catch { throw invalidRecord(); }
}
function validateRecord(row: CloudObject, owner: string, recordKind: RecordKind, id: string) {
  checkCloudKitError(row);
  if (row.zoneID) validateZone(row.zoneID, owner);
  if (row.recordType !== recordTypes[recordKind] || row.recordName !== `${recordKind}-${id}` ||
      typeof row.recordChangeTag !== "string") throw invalidRecord();
}
function decodeDevice(row: CloudObject, owner: string) {
  const id = identifier(row, "deviceID");
  validateRecord(row, owner, "device", id);
  const observedAt = date(row, "observedAt");
  const age = Date.now() - Date.parse(observedAt);
  return {
    id, platform: parseField(row, "platform", z.enum(["macOS", "iOS"])),
    consentGeneration: identifier(row, "consentGeneration"), observedAt,
    activeSessionID: optionalID(row, "activeSessionID"), sessionState: parseField(row, "sessionState", deviceSessionState),
    capturePresented: boolean(row, "capturePresented"), capabilities: jsonField(row, "capabilitiesJSON", z.array(actions).max(actions.options.length)),
    enabled: boolean(row, "enabled"), online: age >= -30_000 && age <= 90_000,
  };
}
function normalizedArgs(action: Action, value: unknown) {
  const input = actionArgs[action].safeParse(value);
  if (!input.success) throw new CloudKitError("invalid_input", "Check the exact native command arguments.");
  const normalized = { ...input.data } as Record<string, unknown>;
  for (const key of ["goalID", "projectID", "planBlockID", "blockID", "templateID", "sessionID", "distractionID", "itemID", "entryID", "habitID"]) {
    if (typeof normalized[key] === "string") normalized[key] = normalized[key].toUpperCase();
  }
  for (const key of ["tagIDStrings", "entryIDs"]) {
    if (Array.isArray(normalized[key])) normalized[key] = normalized[key].map((id: string) => id.toUpperCase());
  }
  if (new TextEncoder().encode(JSON.stringify(normalized)).byteLength > 12_000) {
    throw new CloudKitError("invalid_input", "The native command arguments exceed the allowed size.");
  }
  return normalized;
}
const executionActions = <K extends Action>(action: K) => commandInput.omit({ targetDeviceID: true, expiresInSeconds: true }).extend({ action: z.literal(action), args: actionArgs[action] });
const baseExecutionCommandInput = z.discriminatedUnion("action", [executionActions("start_focus"), executionActions("pause_focus"), executionActions("resume_focus"), executionActions("extend_focus"), executionActions("end_focus"), executionActions("capture_distraction"), executionActions("dismiss_capture"), executionActions("copy_day"), executionActions("materialize_day"), executionActions("reconcile_template"), executionActions("create_block"), executionActions("update_block"), executionActions("delete_block"), executionActions("create_template"), executionActions("update_template"), executionActions("archive_template")]);
const executionCommandInput = z.discriminatedUnion("action", [
  ...baseExecutionCommandInput.options,
  ...Object.keys(anchorParityActionArgs).map(action => executionActions(action as keyof typeof anchorParityActionArgs)),
]);
// The MCP tool input has a plain object root for connector clients. The
// discriminated schema above remains authoritative for action/args matching.
const baseExecutionCommandCatalogue = commandInput.omit({ targetDeviceID: true, expiresInSeconds: true }).extend({
  action: baseActions.describe("Choose an Anchor action, then use the matching arguments schema."),
  args: z.union(Object.entries(baseActionArgs).map(([action, schema]) => schema.describe(`Arguments for ${action}.`))),
});
const executionCommandCatalogue = commandInput.omit({ targetDeviceID: true, expiresInSeconds: true }).extend({
  action: actions.describe("Choose an Anchor action, then use the matching arguments schema."),
  args: z.union(Object.entries(actionArgs).map(([action, schema]) => schema.describe(`Arguments for ${action}.`))),
});
const baseDirectCommandCatalogue = commandInput.extend(baseExecutionCommandCatalogue.pick({ action: true, args: true }).shape);
const directCommandCatalogue = commandInput.extend(executionCommandCatalogue.pick({ action: true, args: true }).shape);
const planBlockInput = z.strictObject({ id: uuid });
const nativeStateInput = z.strictObject({});
const nativeStateResult = z.strictObject({ activeSessionID: uuid.nullable(), sessionState: deviceSessionState, capturePresented: z.boolean(), capabilities: z.array(actions).max(actions.options.length) });
const nativePlanBlockResult = z.strictObject({ id: uuid, version: timestamp, expectedUpdatedAt: timestamp, data: z.strictObject({
  title, plannedStart: timestamp, plannedSeconds, kindRaw: kind, flexibilityRaw: flexibility,
  stateRaw: z.enum(["planned", "inProgress", "completed", "skipped", "moved"]), updatedAt: timestamp, projectID: uuid.nullable(), templateID: uuid.nullable(),
  templateOccurrenceDay: timestamp.nullable(), isTemplateOverride: z.boolean(),
}) });
const nativeCommandResult = z.strictObject({
  id: uuid, action: actions, status: z.enum(["applied", "failed"]), completedAt: timestamp,
  sessionID: uuid.nullable(), sessionState: receiptSessionState, capturePresented: z.boolean(),
  result: z.strictObject({ affectedRecordIDs: z.array(uuid).max(500), affectedRecordCount: z.number().int().nonnegative() }).nullable(),
  errorCode: errorCode.nullable(),
});
function invalidExecutionResult() { return new CloudKitError("invalid_response", "The native Anchor receipt does not match the requested operation."); }

export const anchorExecutionTools: Record<string, ExecutionToolSpec> = {
  ...anchorParityTools,
  anchor_get_native_state: {
    description: "Request live state from the opted-in native Anchor app. Poll get_device_execution_job for the device receipt.",
    schema: nativeStateInput, write: false, qualificationGroup: "anchor-commands",
    parse: args => nativeStateInput.parse(args), operationKey: () => null,
    validateResult(_args, result, state) {
      if (state !== "read") throw invalidExecutionResult();
      const receipt = nativeStateResult.parse(result);
      if ((receipt.activeSessionID === null) !== (receipt.sessionState === "idle")) throw invalidExecutionResult();
    },
  },
  anchor_get_native_plan_block: {
    description: "Request a native planner block by UUID. Poll get_device_execution_job for its current expectedUpdatedAt before updating or deleting.",
    schema: planBlockInput, write: false, qualificationGroup: "anchor-commands",
    parse: args => planBlockInput.parse(args), operationKey: () => null,
    validateResult(args, result, state) {
      const request = planBlockInput.parse(args), receipt = nativePlanBlockResult.parse(result);
      if (state !== "read" || request.id.toUpperCase() !== receipt.id.toUpperCase() || receipt.version !== receipt.expectedUpdatedAt || receipt.version !== receipt.data.updatedAt) throw invalidExecutionResult();
    },
  },
  anchor_execute_command: {
    description: "Queue a user-confirmed action for the single enrolled native Anchor app. Use the exact active session ID for focus controls, null for planning or start. Poll get_device_execution_job for the actual receipt.",
    schema: executionCommandInput, catalogueSchema: z.toJSONSchema(baseExecutionCommandCatalogue), write: true, qualificationGroup: "anchor-commands",
    catalogueSchemaForGroups: groups => z.toJSONSchema(groups.has(anchorParityGroup) ? executionCommandCatalogue : baseExecutionCommandCatalogue),
    argumentQualification: args => anchorParityCapability(executionCommandInput.parse(args).action) ? anchorParityGroup : undefined,
    requiredCapabilities: args => {
      const capability = anchorParityCapability(executionCommandInput.parse(args).action);
      return capability ? [capability] : [];
    },
    parse(args) {
      const input = executionCommandInput.parse(args), expectedSessionID = input.expectedSessionID?.toUpperCase() ?? null;
      if (activeFocusActions.has(input.action) !== (expectedSessionID !== null)) throw new CloudKitError("invalid_input", "Use the exact active session ID for focus controls and null for planning or start.");
      return { ...input, id: input.id.toUpperCase(), expectedSessionID, args: normalizedArgs(input.action, input.args) };
    },
    operationKey: args => (args as { id: string }).id,
    validateResult(args, result, state, code) {
      const request = executionCommandInput.parse(args), receipt = nativeCommandResult.parse(result);
      if (request.id.toUpperCase() !== receipt.id.toUpperCase() || request.action !== receipt.action ||
        (state === "applied" ? receipt.status !== "applied" || receipt.errorCode !== null : state !== "rejected" || receipt.status !== "failed" || receipt.errorCode !== code)) throw invalidExecutionResult();
    },
  },
};

function decodeCommand(row: CloudObject, owner: string) {
  const id = identifier(row, "commandID");
  validateRecord(row, owner, "command", id);
  const action = parseField(row, "action", actions);
  const args = jsonField(row, "argsJSON", z.unknown());
  return {
    id, targetDeviceID: identifier(row, "targetDeviceID"), consentGeneration: identifier(row, "consentGeneration"),
    action, issuedAt: date(row, "issuedAt"), expiresAt: date(row, "expiresAt"), expectedSessionID: optionalID(row, "expectedSessionID"),
    args: normalizedArgs(action, args), status: parseField(row, "status", z.enum(["pending", "claimed"])), claimedAt: optionalDate(row, "claimedAt"),
  };
}
const receiptResult = z.strictObject({ affectedRecordIDs: z.array(uuid).max(500), affectedRecordCount: z.number().int().nonnegative() })
  .refine(result => result.affectedRecordCount >= result.affectedRecordIDs.length);
function decodeReceipt(row: CloudObject, owner: string) {
  const id = identifier(row, "commandID");
  validateRecord(row, owner, "receipt", id);
  const result = rawField(row, "resultJSON") === null ? null : jsonField(row, "resultJSON", receiptResult);
  return { id, targetDeviceID: identifier(row, "targetDeviceID"), consentGeneration: identifier(row, "consentGeneration"),
    action: parseField(row, "action", actions), status: parseField(row, "status", z.enum(["applied", "failed", "unconfirmed"])),
    completedAt: date(row, "completedAt"), sessionID: optionalID(row, "sessionID"), sessionState: parseField(row, "sessionState", receiptSessionState),
    capturePresented: boolean(row, "capturePresented"), result, errorCode: parseField(row, "errorCode", errorCode.nullable()),
  };
}

async function lookup(client: CloudKitClient, owner: string, kind: RecordKind, id: string) {
  const name = `${kind}-${id}`;
  const data = await client.request("records/lookup", { zoneID: commandZone, records: [{ recordName: name }], desiredKeys: fields[kind] });
  const rows = asObjects(data.records);
  if (rows.length !== 1 || rows[0]!.recordName !== name) throw invalidRecord();
  const row = rows[0]!;
  if (row.zoneID) validateZone(row.zoneID, owner);
  if (row.serverErrorCode === "NOT_FOUND" || row.serverErrorCode === "UNKNOWN_ITEM") return null;
  checkCloudKitError(row);
  return row;
}
function pendingCommand(command: ReturnType<typeof decodeCommand>) {
  const { args: _privateArgs, consentGeneration: _generation, ...publicCommand } = command;
  const expired = Date.parse(command.expiresAt) <= Date.now();
  const status = expired ? (command.status === "pending" ? "expired" : "unconfirmed") : command.status;
  return { ...publicCommand, status, applied: null, receiptReceived: false };
}
async function commandStatus(client: CloudKitClient, owner: string, command: ReturnType<typeof decodeCommand>) {
  const row = await lookup(client, owner, "receipt", command.id);
  if (!row) {
    const pending = pendingCommand(command);
    if (pending.status === "pending") {
      const deviceRow = await lookup(client, owner, "device", command.targetDeviceID);
      const device = deviceRow ? decodeDevice(deviceRow, owner) : null;
      if (!device?.enabled || device.consentGeneration !== command.consentGeneration) return { ...pending, status: "consent_changed" };
    }
    return pending;
  }
  const receipt = decodeReceipt(row, owner);
  if (receipt.id !== command.id || receipt.targetDeviceID !== command.targetDeviceID ||
      receipt.consentGeneration !== command.consentGeneration || receipt.action !== command.action) throw invalidRecord();
  const { consentGeneration: _generation, ...publicReceipt } = receipt;
  return { ...publicReceipt, applied: receipt.status === "unconfirmed" ? null : receipt.status === "applied", receiptReceived: true };
}
function stringField(value: string) { return { value, type: "STRING" }; }
function timestampField(value: number) { return { value, type: "TIMESTAMP" }; }

export const anchorCommandTools = {
  anchor_list_devices: qualificationTool(journalTool("List native devices that opted in to Anchor commands. A fresh online receipt is required for targeting.", z.strictObject({ limit: z.number().int().min(1).max(100).default(25), cursor: z.string().min(1).max(8192).optional() }),
    async (client, owner, input) => {
      const data = await client.request("changes/zone", { zones: [{ zoneID: commandZone, ...(input.cursor ? { syncToken: input.cursor } : {}), desiredRecordTypes: [recordTypes.device], desiredKeys: fields.device, resultsLimit: input.limit }] });
      const [zone] = asObjects(data.zones);
      if (!zone) throw invalidRecord();
      checkCloudKitError(zone);
      validateZone(zone.zoneID, owner);
      if (typeof zone.moreComing !== "boolean" || (zone.moreComing && typeof zone.syncToken !== "string")) throw invalidRecord();
      const records = asObjects(zone.records);
      for (const record of records) checkCloudKitError(record);
      const items = records.filter(row => row.deleted !== true && row.recordType === recordTypes.device).map(row => {
        const { consentGeneration: _generation, ...device } = decodeDevice(row, owner);
        return device;
      });
      return { items, nextCursor: zone.moreComing ? zone.syncToken : null };
    }), "anchor-commands"),
  anchor_queue_command: { ...qualificationTool(journalTool("Queue one user-confirmed operation to an explicitly selected opted-in native device. Use an exact active session ID for focus controls. Starting focus or changing the planner requires an idle device and null expectedSessionID. This queues a request; poll anchor_get_command_status for the actual device receipt.", queueInput,
    async (client, owner, input, context) => {
      if (anchorParityCapability(input.action) && !context.qualificationGroups?.has(anchorParityGroup)) {
        throw new CloudKitError("unavailable", "This native action is not yet qualified.");
      }
      const id = input.id.toUpperCase(), targetDeviceID = input.targetDeviceID.toUpperCase();
      const expectedSessionID = input.expectedSessionID?.toUpperCase() ?? null;
      const args = normalizedArgs(input.action, input.args);
      if (activeFocusActions.has(input.action) !== (expectedSessionID !== null)) throw new CloudKitError("invalid_input", "Use the exact active session ID for focus controls and null for planning or start.");
      const existing = await lookup(client, owner, "command", id);
      if (existing) {
        const command = decodeCommand(existing, owner);
        if (command.targetDeviceID !== targetDeviceID || command.action !== input.action || command.expectedSessionID !== expectedSessionID ||
            Date.parse(command.expiresAt) - Date.parse(command.issuedAt) !== input.expiresInSeconds * 1000 || JSON.stringify(command.args) !== JSON.stringify(args)) {
          throw new CloudKitError("conflict", "This command ID is already in use. Read its receipt first.");
        }
        return commandStatus(client, owner, command);
      }
      const deviceRow = await lookup(client, owner, "device", targetDeviceID);
      if (!deviceRow) throw new CloudKitError("not_found", "The native device is not enrolled.");
      const device = decodeDevice(deviceRow, owner);
      if (!device.enabled || !device.online || !device.capabilities.includes(input.action)) throw new CloudKitError("device_unavailable", "Open Anchor and enable this action on the target device.");
      if (expectedSessionID === null && (device.activeSessionID !== null || device.sessionState !== "idle")) {
        throw new CloudKitError("device_busy", "Starting focus or changing the planner requires an idle device. Choose an idle device or retry once focus ends.");
      }
      if (expectedSessionID !== null && (device.activeSessionID !== expectedSessionID || device.sessionState === "idle")) {
        throw new CloudKitError("conflict", "The native device's active session changed. Read its state again.");
      }
      const now = Date.now();
      const recordName = `command-${id}`;
      const commandFields: CloudObject = {
        commandID: stringField(id), targetDeviceID: stringField(targetDeviceID), consentGeneration: stringField(device.consentGeneration),
        action: stringField(input.action), issuedAt: timestampField(now), expiresAt: timestampField(now + input.expiresInSeconds * 1000),
        ...(expectedSessionID ? { expectedSessionID: stringField(expectedSessionID) } : {}), argsJSON: stringField(JSON.stringify(args)), status: stringField("pending"),
      };
      const data = await client.request("records/modify", { zoneID: commandZone, atomic: true, operations: [{ operationType: "create", record: { recordName, recordType: recordTypes.command, fields: commandFields }, desiredKeys: fields.command }] });
      const rows = asObjects(data.records);
      if (rows.length !== 1) throw invalidRecord();
      checkCloudKitError(rows[0]!);
      const command = decodeCommand(rows[0]!, owner);
      if (command.id !== id || command.targetDeviceID !== targetDeviceID || command.action !== input.action || command.consentGeneration !== device.consentGeneration ||
          command.expectedSessionID !== expectedSessionID || Date.parse(command.issuedAt) !== now ||
          Date.parse(command.expiresAt) !== now + input.expiresInSeconds * 1000 || JSON.stringify(command.args) !== JSON.stringify(args)) throw invalidRecord();
      return pendingCommand(command);
    }, true, true), "anchor-commands"),
    catalogueSchemaForGroups: (groups: ReadonlySet<string>) => z.toJSONSchema(groups.has(anchorParityGroup) ? directCommandCatalogue : baseDirectCommandCatalogue),
  },
  anchor_get_command_status: qualificationTool(journalTool("Read the native receipt for a queued Anchor command. Only a receipt with applied status means the device executed it.", z.strictObject({ id: uuid }),
    async (client, owner, input) => {
      const row = await lookup(client, owner, "command", input.id.toUpperCase());
      if (!row) throw new CloudKitError("not_found", "The native command was not found.");
      return commandStatus(client, owner, decodeCommand(row, owner));
    }), "anchor-commands"),
};
