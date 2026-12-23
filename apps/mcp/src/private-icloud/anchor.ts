import { z } from "zod";
import { asObject, asObjects, checkCloudKitError, CloudKitError, type CloudKitClient, type CloudObject, type CloudKitProduct } from "./cloudkit.js";
import { createPrivateICloudWorker, journalTool, qualificationTool } from "./worker.js";
import { anchorCommandTools, anchorExecutionTools } from "./anchor-commands.js";

export const anchorProduct: CloudKitProduct = {
  id: "anchor",
  displayName: "Anchor",
  container: "iCloud.com.significanthobbies.anchor",
  origin: "https://anchor-icloud-mcp.sarthakagrawal927.workers.dev",
  audience: "https://mcp.significanthobbies.com/anchor/mcp",
  readScope: "anchor.read",
  writeScope: "anchor.icloud.write",
};

// Anchor owns the SwiftData CloudKit zone. Project only explicitly approved
// scalar fields: no distraction text, learned keywords or continuity payloads.
const anchorZone = { zoneName: "com.apple.coredata.cloudkit.zone" };
const definitions = {
  savedTag: { recordType: "CD_SavedTag", fields: ["id", "name", "createdAt", "archivedAt", "tintIndex"] },
  project: { recordType: "CD_Project", fields: ["id", "name", "createdAt", "archivedAt", "tintIndex", "symbolName"] },
  goal: { recordType: "CD_Goal", fields: ["id", "title", "createdAt", "archivedAt", "tintIndex", "symbolName", "themeRaw"] },
  planBlock: { recordType: "CD_PlanBlock", fields: ["id", "title", "plannedStart", "plannedSeconds", "kindRaw", "flexibilityRaw", "stateRaw", "updatedAt", "projectID", "templateID", "templateOccurrenceDay", "isTemplateOverride"] },
  scheduleTemplate: { recordType: "CD_ScheduleTemplate", fields: ["id", "title", "projectID", "createdAt", "updatedAt", "archivedAt", "startMinutesFromMidnight", "plannedSeconds", "weekdayMask", "kindRaw", "flexibilityRaw", "isBehaviorHabit"] },
  focusSession: { recordType: "CD_FocusSession", fields: ["id", "startedAt", "endedAt", "plannedSeconds", "bankedSeconds", "runningSince", "stateRaw", "endReasonRaw", "pausedAt", "intent", "computerActiveSeconds", "computerAwaySeconds"] },
  distraction: { recordType: "CD_Distraction", fields: ["id", "capturedAt", "kindRaw", "kindConfidence", "kindIsUserSet", "offsetSeconds", "didReturnToFocus", "handledAt"] },
} as const;
const kinds = z.enum(["savedTag", "project", "goal", "planBlock", "scheduleTemplate", "focusSession", "distraction"]);
type Kind = z.infer<typeof kinds>;
const uuid = z.uuid();
const dateFields = new Set(["createdAt", "archivedAt", "updatedAt", "plannedStart", "templateOccurrenceDay", "startedAt", "endedAt", "runningSince", "pausedAt", "capturedAt", "handledAt"]);
const tagName = z.string().trim().min(1).max(200);
const symbolName = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/u);
const tintIndex = z.number().int().min(0).max(15);
const expectedVersion = z.string().min(1).max(512);
type MetadataKind = "savedTag" | "project" | "goal";

interface AnchorRow {
  id: string;
  recordName: string;
  version: string;
  data: Record<string, string | boolean | number | null>;
}

function invalidRecord() {
  return new CloudKitError("invalid_response", "Anchor returned an unexpected native record.");
}

function validateZone(value: unknown, owner: string) {
  const zone = asObject(value);
  if (zone.zoneName !== anchorZone.zoneName || (zone.ownerRecordName && zone.ownerRecordName !== owner)) throw invalidRecord();
}

function fieldValue(fields: CloudObject, field: string) {
  const value = fields[`CD_${field}`];
  if (value == null) return null;
  const inner = asObject(value).value;
  if (inner == null) return null;
  if (dateFields.has(field) && typeof inner === "number" && Number.isFinite(inner)) return new Date(inner).toISOString();
  if (typeof inner === "boolean" || typeof inner === "string" || (typeof inner === "number" && Number.isFinite(inner))) return inner;
  return null;
}

function decode(kind: Kind, row: CloudObject, owner: string): AnchorRow {
  checkCloudKitError(row);
  if (row.zoneID) validateZone(row.zoneID, owner);
  const definition = definitions[kind];
  if (row.recordType !== definition.recordType || typeof row.recordName !== "string" || typeof row.recordChangeTag !== "string") throw invalidRecord();
  const fields = asObject(row.fields);
  if (fields.CD_entityName && fieldValue(fields, "entityName") !== definition.recordType.slice(3)) throw invalidRecord();
  const id = uuid.safeParse(fieldValue(fields, "id"));
  if (!id.success) throw invalidRecord();
  const data = Object.fromEntries(definition.fields.map(field => [field, fieldValue(fields, field)]));
  delete data.id;
  return { id: id.data.toUpperCase(), recordName: row.recordName, version: row.recordChangeTag, data };
}

function publicRow(row: AnchorRow) { return { id: row.id, version: row.version, data: row.data }; }

async function page(client: CloudKitClient, owner: string, kind: Kind, cursor?: string, limit = 100) {
  const definition = definitions[kind];
  const response = await client.request("changes/zone", {
    zones: [{ zoneID: anchorZone, ...(cursor ? { syncToken: cursor } : {}),
      desiredRecordTypes: [definition.recordType],
      desiredKeys: ["CD_entityName", ...definition.fields.map(field => `CD_${field}`)],
      resultsLimit: limit }],
  });
  const [result] = asObjects(response.zones);
  if (!result) throw invalidRecord();
  checkCloudKitError(result);
  validateZone(result.zoneID, owner);
  if (typeof result.moreComing !== "boolean" || (result.moreComing && typeof result.syncToken !== "string")) throw invalidRecord();
  const records = asObjects(result.records);
  for (const record of records) checkCloudKitError(record);
  const removedNames = records.filter(row => row.deleted === true).map(row => {
    if (typeof row.recordName !== "string") throw invalidRecord();
    return row.recordName;
  });
  const rows = records.filter(row => row.deleted !== true && row.recordType === definition.recordType).map(row => decode(kind, row, owner));
  return { rows, removedNames, nextCursor: result.moreComing ? String(result.syncToken) : null };
}

async function allRows(client: CloudKitClient, owner: string, kind: Kind) {
  const records = new Map<string, AnchorRow>();
  let cursor: string | undefined;
  // The live zone required 12 pages (~15.5 seconds) to resolve one tag.
  // The gateway allows 45 seconds, leaving time for the final 8-second Apple
  // request, an optional 8-second write, and credential persistence.
  // Stop between pages to preserve the already rotated Apple credential.
  const lastPageStart = Date.now() + 20_000;
  for (let pages = 0; pages < 60 && Date.now() < lastPageStart; pages++) {
    const result = await page(client, owner, kind, cursor);
    for (const name of result.removedNames) records.delete(name);
    for (const row of result.rows) records.set(row.recordName, row);
    if (!result.nextCursor) {
      const rows = [...records.values()];
      return rows;
    }
    cursor = result.nextCursor;
  }
  throw new CloudKitError("scan_limit", "Too many records to safely resolve this operation. Use paginated reads.");
}

function findRow(rows: AnchorRow[], id: string) {
  const matching = rows.filter(row => row.id === id);
  if (matching.length > 1) throw new CloudKitError("conflict", "Anchor contains more than one record with this ID.");
  return matching[0];
}

function checkName(rows: AnchorRow[], name: string, id: string, kind: "tag" | "project" = "tag") {
  if (rows.some(row => row.id !== id && typeof row.data.name === "string" &&
      row.data.name.trim().localeCompare(name, "en", { sensitivity: "base" }) === 0)) {
    throw new CloudKitError("conflict", `A ${kind} with this name already exists. Use or restore it.`);
  }
}

async function stableRecordName(id: string, kind: MetadataKind = "savedTag") {
  // The native domain UUID and Core Data's CloudKit recordName are distinct.
  const label = kind === "savedTag" ? "saved-tag" : kind;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`anchor-${label}:${id}`)));
  const bytes = hash.slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function stringField(value: string) { return { value, type: "STRING" }; }
function intField(value: number) { return { value, type: "INT64" }; }
function timestampField(value: number | null) { return { value, type: "TIMESTAMP" }; }

async function writeMetadata(client: CloudKitClient, owner: string, kind: MetadataKind, operation: "create" | "update", recordName: string,
  fields: CloudObject, version?: string) {
  const definition = definitions[kind];
  const response = await client.request("records/modify", {
    zoneID: anchorZone, atomic: true,
    operations: [{
      operationType: operation,
      record: { recordName, recordType: definition.recordType, fields, ...(version ? { recordChangeTag: version } : {}) },
      desiredKeys: ["CD_entityName", ...definition.fields.map(field => `CD_${field}`)],
    }],
  });
  const [row] = asObjects(response.records);
  if (!row) throw invalidRecord();
  checkCloudKitError(row);
  if (row.recordName !== recordName) throw invalidRecord();
  return publicRow(decode(kind, row, owner));
}

const metadataCreate = z.strictObject({ id: uuid, symbolName: symbolName.optional(), tintIndex: tintIndex.default(0), confirm: z.literal(true) });
const metadataUpdate = z.strictObject({
  id: uuid, expectedVersion, symbolName: symbolName.optional(), tintIndex: tintIndex.optional(),
  archived: z.boolean().optional(), confirm: z.literal(true),
});
const projectCreate = metadataCreate.extend({ name: tagName });
const goalCreate = metadataCreate.extend({ title: tagName });
const projectUpdate = metadataUpdate.extend({ name: tagName.optional() }).refine(input =>
  input.name !== undefined || input.symbolName !== undefined || input.tintIndex !== undefined || input.archived !== undefined);
const goalUpdate = metadataUpdate.extend({ title: tagName.optional() }).refine(input =>
  input.title !== undefined || input.symbolName !== undefined || input.tintIndex !== undefined || input.archived !== undefined);

async function createMetadata(client: CloudKitClient, owner: string, kind: "project" | "goal", input: z.infer<typeof metadataCreate> & { label: string }) {
  const id = input.id.toUpperCase();
  const rows = await allRows(client, owner, kind);
  const existing = findRow(rows, id);
  const labelField = kind === "project" ? "name" : "title";
  const symbol = input.symbolName ?? (kind === "project" ? "folder" : "target");
  if (existing) {
    if (existing.data[labelField] === input.label && existing.data.tintIndex === input.tintIndex &&
        existing.data.symbolName === symbol && !existing.data.archivedAt) return publicRow(existing);
    throw new CloudKitError("conflict", `This ${kind} ID has already been used. Read the record first.`);
  }
  if (kind === "project") checkName(rows, input.label, id, kind);
  // Both native models and the Production schema define an empty notes default.
  // Goal.themeRaw is optional; omitting it retains the native default.
  const fields: CloudObject = {
    CD_entityName: stringField(definitions[kind].recordType.slice(3)),
    CD_id: stringField(id), [`CD_${labelField}`]: stringField(input.label), CD_symbolName: stringField(symbol),
    CD_tintIndex: intField(input.tintIndex), CD_createdAt: timestampField(Date.now()),
    CD_notes: stringField(""),
  };
  // These persisted legacy project fields are inert defaults. Never expose or modify them.
  if (kind === "project") {
    fields.CD_hourlyRate = { value: 0, type: "DOUBLE" };
    fields.CD_currencyCode = stringField("USD");
  }
  return writeMetadata(client, owner, kind, "create", await stableRecordName(id, kind), fields);
}

async function updateMetadata(client: CloudKitClient, owner: string, kind: "project" | "goal", input: z.infer<typeof metadataUpdate> & { label?: string | undefined }) {
  const id = input.id.toUpperCase();
  const rows = await allRows(client, owner, kind);
  const current = findRow(rows, id);
  if (!current || current.version !== input.expectedVersion) throw new CloudKitError("conflict", `Read the current ${kind} before editing.`);
  if (kind === "project" && (input.label !== undefined || input.archived === false)) {
    const label = input.label ?? current.data.name;
    if (typeof label !== "string" || !label.trim()) throw invalidRecord();
    checkName(rows, label.trim(), id, kind);
  }
  const fields: CloudObject = {};
  if (input.label !== undefined) fields[kind === "project" ? "CD_name" : "CD_title"] = stringField(input.label);
  if (input.symbolName !== undefined) fields.CD_symbolName = stringField(input.symbolName);
  if (input.tintIndex !== undefined) fields.CD_tintIndex = intField(input.tintIndex);
  if (input.archived !== undefined) fields.CD_archivedAt = timestampField(input.archived ? Date.now() : null);
  return writeMetadata(client, owner, kind, "update", current.recordName, fields, current.version);
}

export const anchorTools = {
  anchor_get_capabilities: journalTool("Verify the paired private Anchor SwiftData zone and list its supported operations.", z.strictObject({}),
    async (client, owner, _input, context) => {
      const data = await client.request("zones/list");
      const matching = asObjects(data.zones).find(item => asObject(item.zoneID).zoneName === anchorZone.zoneName);
      if (matching) { checkCloudKitError(matching); validateZone(matching.zoneID, owner); }
      const writableTypes = context.writesEnabled === false ? [] : context.qualificationGroups?.has("anchor-metadata") ? ["savedTag", "project", "goal"] : ["savedTag"];
      const nativeCommandReads = context.qualificationGroups?.has("anchor-commands") === true;
      const nativeCommands = nativeCommandReads && context.writesEnabled !== false;
      const commandZone = nativeCommandReads ? asObjects(data.zones).find(item => asObject(item.zoneID).zoneName === "AnchorAgentCommands") : undefined;
      if (commandZone) {
        checkCloudKitError(commandZone);
        const zone = asObject(commandZone.zoneID);
        if (zone.ownerRecordName && zone.ownerRecordName !== owner) throw invalidRecord();
      }
      const writeActions = writableTypes.length === 0 ? [] : ["create", "rename", "recolor", "archive", "restore"];
      if (writableTypes.includes("project")) writeActions.push("change_symbol");
      return { journalReady: Boolean(matching), readTypes: kinds.options, writableTypes, writeActions, nativeCommandReads, nativeCommands, nativeCommandZoneReady: Boolean(commandZone) };
    }),
  anchor_list_records: journalTool("List a page of the selected native Anchor record type. Follow nextCursor until null.", z.strictObject({
    type: kinds, limit: z.number().int().min(1).max(100).default(25), cursor: z.string().min(1).max(8192).optional(),
  }), async (client, owner, input) => {
    const result = await page(client, owner, input.type, input.cursor, input.limit);
    return { items: result.rows.map(publicRow), nextCursor: result.nextCursor };
  }),
  anchor_get_record: journalTool("Read a record by native domain UUID and exact type; obtain its version before updating.", z.strictObject({ type: kinds, id: uuid }),
    async (client, owner, input) => {
      const records = await allRows(client, owner, input.type);
      const record = findRow(records, input.id.toUpperCase());
      if (!record) throw new CloudKitError("not_found", "The Anchor record was not found.");
      return publicRow(record);
    }),
  anchor_create_tag: journalTool("Create one saved tag with a stable client-generated UUID and user confirmation.", z.strictObject({
    id: uuid, name: tagName, tintIndex: z.number().int().min(0).max(15).default(0), confirm: z.literal(true),
  }), async (client, owner, input) => {
    const id = input.id.toUpperCase();
    const rows = await allRows(client, owner, "savedTag");
    const existing = findRow(rows, id);
    if (existing) {
      if (existing.data.name === input.name && existing.data.tintIndex === input.tintIndex && !existing.data.archivedAt) return publicRow(existing);
      throw new CloudKitError("conflict", "This ID has already been used. Read the tag first.");
    }
    checkName(rows, input.name, id);
    return writeMetadata(client, owner, "savedTag", "create", await stableRecordName(id), {
      CD_entityName: stringField("SavedTag"), CD_id: stringField(id), CD_name: stringField(input.name),
      CD_tintIndex: intField(input.tintIndex), CD_createdAt: timestampField(Date.now()),
    });
  }, true),
  anchor_update_tag: journalTool("Rename, recolor, archive or restore a saved tag using its current version and user confirmation.", z.strictObject({
    id: uuid, expectedVersion: z.string().min(1).max(512),
    name: tagName.optional(), tintIndex: z.number().int().min(0).max(15).optional(), archived: z.boolean().optional(),
    confirm: z.literal(true),
  }).refine(input => input.name !== undefined || input.tintIndex !== undefined || input.archived !== undefined),
  async (client, owner, input) => {
    const id = input.id.toUpperCase();
    const rows = await allRows(client, owner, "savedTag");
    const current = findRow(rows, id);
    if (!current || current.version !== input.expectedVersion) throw new CloudKitError("conflict", "Read the current tag before editing.");
    const fields: CloudObject = {};
    if (input.name !== undefined) { checkName(rows, input.name, id); fields.CD_name = stringField(input.name); }
    if (input.tintIndex !== undefined) fields.CD_tintIndex = intField(input.tintIndex);
    if (input.archived !== undefined) fields.CD_archivedAt = timestampField(input.archived ? Date.now() : null);
    return writeMetadata(client, owner, "savedTag", "update", current.recordName, fields, current.version);
  }, true),
  anchor_create_project: qualificationTool(journalTool("Create a project with a stable UUID, name, optional SF Symbol and tint. Confirm the change with the user.", projectCreate,
    (client, owner, input) => createMetadata(client, owner, "project", { ...input, label: input.name }), true), "anchor-metadata"),
  anchor_update_project: qualificationTool(journalTool("Rename, recolor, change symbol, archive or restore a project using its exact current version. Confirm the change with the user.", projectUpdate,
    (client, owner, input) => updateMetadata(client, owner, "project", { ...input, label: input.name }), true), "anchor-metadata"),
  anchor_create_goal: qualificationTool(journalTool("Create a goal with a stable UUID, title, optional SF Symbol and tint. Confirm the change with the user.", goalCreate,
    (client, owner, input) => createMetadata(client, owner, "goal", { ...input, label: input.title }), true), "anchor-metadata"),
  anchor_update_goal: qualificationTool(journalTool("Rename, recolor, change symbol, archive or restore a goal using its exact current version. Confirm the change with the user.", goalUpdate,
    (client, owner, input) => updateMetadata(client, owner, "goal", { ...input, label: input.title }), true), "anchor-metadata"),
  ...anchorCommandTools,
};

export default createPrivateICloudWorker(anchorProduct, anchorTools, { hostedJournal:"anchor", execution: { specs: anchorExecutionTools } });
