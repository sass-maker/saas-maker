import { z } from 'zod';
import type { ExecutionToolSpec } from './execution.js';
import {
  checkCloudKitError,
  asObjects,
  asObject,
  type CloudObject,
  type CloudKitClient,
  CloudKitError,
} from './cloudkit.js';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
const date = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });
const text = z.string().trim().min(1).max(200);
const nonnegative = z.number().min(0);
const positive = z.number().positive();
const nutrients = z.strictObject({
  calories: nonnegative,
  protein: nonnegative,
  carbohydrates: nonnegative,
  fat: nonnegative,
  fibre: nonnegative,
});
const labels = z.array(text).max(30).nullish();
const range = z.tuple([nonnegative, nonnegative]).refine(([min, max]) => min <= max);
const meal = z.enum(['Breakfast', 'Lunch', 'Dinner', 'Snack']);
const schemas = {
  food: z.strictObject({
    name: text,
    servingName: text,
    servingGrams: positive.nullish(),
    nutrients,
    isFavorite: z.boolean(),
    isArchived: z.boolean(),
    isCustom: z.boolean(),
    isPackaged: z.boolean().nullish(),
    labels,
    defaultAmount: positive.nullish(),
    lastUsedAt: timestamp.nullish(),
  }),
  foodEntry: z.strictObject({
    foodID: uuid,
    foodName: text,
    meal,
    timestamp,
    servings: positive,
    nutrients,
    isPackaged: z.boolean().nullish(),
    labels,
  }),
  waterEntry: z.strictObject({ timestamp, millilitres: z.number().int().nonnegative() }),
  weightEntry: z.strictObject({ date: timestamp, kilograms: positive }),
  routine: z.strictObject({
    name: text,
    period: z.enum(['Morning', 'Evening', 'Either']),
    isArchived: z.boolean(),
  }),
  checkIn: z.strictObject({ routineID: uuid, date: timestamp }),
  goalCycle: z.strictObject({
    kind: z.enum(['cut', 'gain', 'recomposition']),
    goal: text,
    startOn: date,
    endOn: date.nullish(),
    calorieRange: range.nullish(),
    proteinRange: range.nullish(),
    createdAt: timestamp,
    updatedAt: timestamp,
  }),
  profile: z.strictObject({
    name: z.string().max(200),
    units: text.nullish(),
    genderIdentity: text.nullish(),
    age: z.number().int().positive().nullish(),
    heightCentimetres: positive.nullish(),
    weightKilograms: positive.nullish(),
    goal: z.enum(['Maintain', 'Gradual loss', 'Gradual gain']),
    activity: z.enum(['Light', 'Moderate', 'High']),
    equationProfile: z
      .enum(['Mifflin–St Jeor (−161 constant)', 'Mifflin–St Jeor (+5 constant)'])
      .nullish(),
    manualCalorieTarget: positive.nullish(),
    manualCalorieRange: range.nullish(),
    manualMacroTargets: nutrients.nullish(),
    targetWeightKilograms: positive.nullish(),
    wakeTime: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/u)
      .nullish(),
    sleepHours: positive.max(24).nullish(),
    fastingThresholdHours: z.number().int().positive().nullish(),
    dailyActionOrder: z.array(text).max(30).nullish(),
    dailyActionHidden: z.array(text).max(30).nullish(),
    onboardingComplete: z.boolean().nullish(),
    waterTargetMillilitres: z.number().int().nonnegative(),
  }),
  cycleContext: z.strictObject({
    enabled: z.boolean(),
    latestPeriodStart: timestamp.nullish(),
    typicalCycleDays: z.number().int().positive().nullish(),
  }),
  theme: z.strictObject({ theme: z.enum(['System', 'Light', 'Dark']) }),
  dailyNote: z.strictObject({ text: z.string().trim().min(1).max(20000) }),
};

export const recordKind = z.enum(
  Object.keys(schemas) as [keyof typeof schemas, ...Array<keyof typeof schemas>]
);
export type RecordKind = z.infer<typeof recordKind>;
const prefix: Record<RecordKind, string> = {
  food: 'food',
  foodEntry: 'entry',
  waterEntry: 'water',
  weightEntry: 'weight',
  routine: 'routine',
  checkIn: 'checkin',
  goalCycle: 'goalcycle',
  profile: 'profile',
  cycleContext: 'cyclecontext',
  theme: 'theme',
  dailyNote: 'note',
};
const singleton: Partial<Record<RecordKind, string>> = {
  profile: '00000000-0000-0000-0000-0000000000a1',
  cycleContext: '00000000-0000-0000-0000-0000000000a2',
  theme: '00000000-0000-0000-0000-0000000000a3',
};
const version = z.string().min(1).max(256);
const id = z.string().min(1).max(50);

export const recordKey = z.strictObject({ kind: recordKind, id: id.optional() });
export const recordList = z.strictObject({
  kind: recordKind,
  cursor: z.string().min(1).max(8192).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const recordCreate = z.strictObject({
  kind: recordKind,
  id: id.optional(),
  data: z.record(z.string(), z.unknown()),
  confirm: z.literal(true),
});
export const recordUpdate = recordCreate.extend({ expectedVersion: version });
export const recordDelete = recordKey.extend({
  expectedVersion: version,
  confirm: z.literal(true),
});
export const savedFoodLog = z.strictObject({
  id: uuid,
  foodId: uuid,
  servings: positive,
  meal,
  timestamp,
  confirm: z.literal(true),
});
export const schemaRequest = z.strictObject({ kind: recordKind });

const executionKind = z.enum(['food', 'foodEntry']);
const executionKey = recordKey.extend({ kind: executionKind, id: uuid });
const executionCreate = recordCreate.extend({ kind: executionKind, id: uuid });
const executionUpdate = recordUpdate.extend({ kind: executionKind, id: uuid });
const executionDelete = recordDelete.extend({ kind: executionKind, id: uuid });
const executionRecord = z.strictObject({
  kind: executionKind, id: uuid, version, modifiedAt: z.number().int().nonnegative(),
  data: z.record(z.string(), z.unknown()).nullable(),
});

function validateExecutionResult(tool: string, args: unknown, result: Record<string, unknown>, state: string) {
  const requested = z.object({ id: uuid, kind: executionKind.optional() }).parse(args);
  const record = executionRecord.parse(result);
  const expectedKind = tool === 'log_saved_food' ? 'foodEntry' : requested.kind;
  if (record.kind !== expectedKind || record.id.toLowerCase() !== requested.id.toLowerCase() || state === 'rejected' ||
    (tool === 'delete_journal_record' && record.data !== null) ||
    (tool !== 'get_journal_record' && tool !== 'delete_journal_record' && record.data === null)) {
    throw new CloudKitError('invalid_response', 'The native Calorie receipt does not match the requested record.');
  }
  if (record.data) schemas[record.kind].parse(record.data);
  if (tool === 'log_saved_food') {
    const log = savedFoodLog.parse(args), entry = schemas.foodEntry.parse(record.data);
    if (entry.foodID.toLowerCase() !== log.foodId.toLowerCase() || entry.servings !== log.servings ||
      entry.meal !== log.meal || Math.floor(Date.parse(entry.timestamp) / 1000) !== Math.floor(Date.parse(log.timestamp) / 1000)) {
      throw new CloudKitError('invalid_response', 'The native saved-food receipt does not match the requested food, serving, meal or time.');
    }
  }
}

function recordExecutionSpec(tool: string, schema: z.ZodType, write: boolean, description: string): ExecutionToolSpec {
  return {
    description, schema, write,
    // Calorie AppModel.executeMCPJob (Calorie build 17, PR #147) reports
    // consent_changed as rejected only without a possible mutation commit.
    // The adapter reports any uncertain commit as indeterminate.
    ...(write ? { retryableRejections: ["consent_changed"] } : {}),
    supports: args => tool === 'log_saved_food' || (typeof args === 'object' && args !== null && 'kind' in args && executionKind.safeParse(args.kind).success),
    parse(args) {
      const input = schema.parse(args) as { id: string; kind?: 'food' | 'foodEntry'; data?: unknown; foodId?: string };
      if (input.kind && input.data !== undefined) {
        const record = schemas[input.kind];
        (tool === 'update_journal_record' ? record.partial() : record).parse(input.data);
      }
      return { ...input, id: input.id.toLowerCase(), ...(input.foodId ? { foodId: input.foodId.toLowerCase() } : {}) };
    },
    operationKey(args) {
      if (!write) return null;
      const input = args as { id: string; kind?: string; expectedVersion?: string };
      return JSON.stringify([input.kind ?? 'foodEntry', input.id, input.expectedVersion ?? null]);
    },
    validateResult(args, result, state) { validateExecutionResult(tool, args, result, state); },
  };
}

export const calorieExecutionTools = {
  get_journal_record: recordExecutionSpec('get_journal_record', executionKey, false, 'Read a saved food or food entry on the enrolled native device.'),
  create_journal_record: recordExecutionSpec('create_journal_record', executionCreate, true, 'Create a saved food or food entry on the enrolled native device.'),
  update_journal_record: recordExecutionSpec('update_journal_record', executionUpdate, true, 'Update a saved food or food entry using its exact current version.'),
  delete_journal_record: recordExecutionSpec('delete_journal_record', executionDelete, true, 'Delete a saved food or food entry using its exact current version.'),
  log_saved_food: recordExecutionSpec('log_saved_food', savedFoodLog, true, 'Atomically log a saved food on the enrolled native device.'),
};

export function describeJournalSchema(kind: RecordKind) {
  return {
    kind,
    id: singleton[kind] ?? (kind === 'dailyNote' ? 'YYYY-MM-DD' : 'Client-generated UUID'),
    create: z.toJSONSchema(schemas[kind]),
    update: z.toJSONSchema(schemas[kind].partial()),
    deletable: !singleton[kind],
  };
}

function journalName(kind: RecordKind, supplied?: string) {
  const fixed = singleton[kind];
  if (fixed && supplied && supplied.toLowerCase() !== fixed) throw invalidRecord();
  const resolved =
    fixed ?? (kind === 'dailyNote' ? date.parse(supplied) : uuid.parse(supplied).toLowerCase());
  return { id: resolved, name: `${prefix[kind]}-${resolved}` };
}

function invalidRecord() {
  return new CloudKitError(
    'invalid_record',
    'The journal record does not match Calorie’s native format.'
  );
}

function normalizeDate(value: unknown) {
  if (typeof value === 'string' && timestamp.safeParse(value).success) {
    return new Date(value).toISOString().replace(/\.\d{3}Z$/u, 'Z');
  }
  return value;
}

function validateRecord(kind: RecordKind, recordId: string, input: CloudObject) {
  const data = schemas[kind].parse(input) as CloudObject;
  const normalized = Object.fromEntries(
    Object.entries(data)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => {
        if (['foodID', 'routineID'].includes(key)) return [key, String(value).toUpperCase()];
        if (
          [
            'timestamp',
            'date',
            'lastUsedAt',
            'createdAt',
            'updatedAt',
            'latestPeriodStart',
          ].includes(key)
        ) {
          return [key, normalizeDate(value)];
        }
        return [key, value];
      })
  );
  if (kind === 'goalCycle' && typeof data.endOn === 'string' && String(data.startOn) > data.endOn) {
    throw invalidRecord();
  }
  return {
    ...normalized,
    ...(kind === 'dailyNote'
      ? { date: recordId }
      : singleton[kind]
        ? {}
        : { id: recordId.toUpperCase() }),
    recordType: kind,
  };
}

function fieldsOnly(kind: RecordKind, raw: CloudObject) {
  return Object.fromEntries(
    Object.keys(schemas[kind].shape)
      .filter((key) => Object.hasOwn(raw, key))
      .map((key) => [key, raw[key]])
  );
}

function encodePayload(record: CloudObject) {
  const bytes = new TextEncoder().encode(
    JSON.stringify(record, (_key, value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      return Object.fromEntries(
        Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      );
    })
  );
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
}

function decodePayload(value: string): CloudObject {
  try {
    const bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
    return asObject(
      JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes))
    );
  } catch {
    throw invalidRecord();
  }
}

export type JournalRecord = {
  kind: RecordKind;
  id: string;
  version: string;
  modifiedAt: number;
  data: CloudObject | null;
};

function matchesPayload(kind: RecordKind, recordId: string, data: CloudObject) {
  if (data.recordType !== kind) return false;
  if (kind === 'dailyNote') return data.date === recordId;
  return Boolean(singleton[kind]) || String(data.id).toLowerCase() === recordId;
}

function decodeRecord(kind: RecordKind, recordId: string, row: CloudObject): JournalRecord {
  const name = journalName(kind, recordId).name;
  checkCloudKitError(row);
  if (
    row.recordName !== name ||
    row.recordType !== 'MirrorRecord' ||
    typeof row.recordChangeTag !== 'string'
  ) {
    throw invalidRecord();
  }
  const fields = asObject(row.fields);
  const modifiedAt = asObject(fields.modifiedAt).value;
  if (typeof modifiedAt !== 'number' || !Number.isFinite(modifiedAt)) throw invalidRecord();
  const payload = fields.payload == null ? null : asObject(fields.payload).value;
  const data =
    payload == null ? null : typeof payload === 'string' ? decodePayload(payload) : undefined;
  if (data === undefined || (data && !matchesPayload(kind, recordId, data))) throw invalidRecord();
  return { kind, id: recordId, version: row.recordChangeTag, modifiedAt, data };
}

function publicRecord(record: JournalRecord) {
  return { ...record, data: record.data ? fieldsOnly(record.kind, record.data) : null };
}

// The endpoint is the signed-in user's private database. Omitting the optional
// owner uses CloudKit's current-user zone identifier, just like the native app.
const zone = { zoneName: 'Sync' };

function validateJournalZone(value: unknown, owner: string) {
  const actualZone = asObject(value);
  if (
    actualZone.zoneName !== zone.zoneName ||
    (actualZone.ownerRecordName && actualZone.ownerRecordName !== owner)
  )
    throw invalidRecord();
}

export async function journalZoneExists(client: CloudKitClient, owner: string) {
  const response = await client.request('zones/list');
  let found = false;
  for (const item of asObjects(response.zones)) {
    const zoneID = asObject(item.zoneID);
    if (zoneID.zoneName === zone.zoneName) {
      checkCloudKitError(item);
      validateJournalZone(item.zoneID, owner);
      found = true;
    }
  }
  return found;
}

async function ensureJournalZone(client: CloudKitClient, owner: string) {
  if (await journalZoneExists(client, owner)) return;
  try {
    const response = await client.request('zones/modify', {
      operations: [{ operationType: 'create', zone: { zoneID: zone } }],
    });
    const [created] = asObjects(response.zones);
    if (!created) throw invalidRecord();
    checkCloudKitError(created);
    validateJournalZone(created.zoneID, owner);
  } catch (error) {
    // The iPhone can initialize the same zone concurrently. Accept the race
    // only after reading the expected zone from the paired private database.
    if (!(error instanceof CloudKitError && error.code === 'conflict')) throw error;
    if (!(await journalZoneExists(client, owner))) throw error;
  }
}

async function lookup(client: CloudKitClient, owner: string, kind: RecordKind, recordId: string) {
  const { name } = journalName(kind, recordId);
  const response = await client.request('records/lookup', {
    zoneID: zone,
    records: [{ recordName: name }],
  });
  const [row] = asObjects(response.records);
  if (!row) throw invalidRecord();
  if (row.serverErrorCode === 'ZONE_NOT_FOUND') checkCloudKitError(row);
  if (row.recordName !== name) throw invalidRecord();
  if (row.zoneID) validateJournalZone(row.zoneID, owner);
  if (row.serverErrorCode === 'NOT_FOUND' || row.serverErrorCode === 'UNKNOWN_ITEM') return null;
  return decodeRecord(kind, recordId, row);
}

export async function getJournalRecord(
  client: CloudKitClient,
  owner: string,
  input: z.infer<typeof recordKey>
) {
  const key = journalName(input.kind, input.id);
  const record = await lookup(client, owner, input.kind, key.id);
  if (!record) throw new CloudKitError('not_found', 'The journal record was not found.');
  return publicRecord(record);
}

function recordIdentity(row: CloudObject) {
  if (typeof row.recordName !== 'string') return null;
  const separator = row.recordName.indexOf('-');
  const kind = recordKind.options.find(
    (candidate) => prefix[candidate] === row.recordName?.toString().slice(0, separator)
  );
  if (!kind) return null;
  return { kind, id: row.recordName.slice(separator + 1) };
}

export async function journalPage(
  client: CloudKitClient,
  owner: string,
  cursor?: string,
  limit = 100
) {
  let page: CloudObject | undefined;
  try {
    const response = await client.request('changes/zone', {
      zones: [{ zoneID: zone, ...(cursor ? { syncToken: cursor } : {}) }],
      resultsLimit: limit,
      desiredRecordTypes: ['MirrorRecord'],
    });
    [page] = asObjects(response.zones);
    if (!page) throw invalidRecord();
    checkCloudKitError(page);
  } catch (error) {
    if (!(error instanceof CloudKitError && error.code === 'zone_not_found')) throw error;
    const exists = await journalZoneExists(client, owner);
    throw new CloudKitError(
      exists ? 'upstream_error' : 'zone_not_found',
      exists
        ? 'The private Sync zone exists, but iCloud could not return its changes.'
        : 'No Calorie Sync zone exists in this private iCloud account. The first confirmed record creation or native iCloud sync initializes it.'
    );
  }
  validateJournalZone(page.zoneID, owner);
  const removedKeys: string[] = [];
  const records = asObjects(page.records).flatMap((row) => {
    checkCloudKitError(row);
    const identity = recordIdentity(row);
    if (!identity) return [];
    if (row.deleted === true) {
      removedKeys.push(`${identity.kind}:${identity.id}`);
      return [];
    }
    const record = decodeRecord(identity.kind, identity.id, row);
    if (!record.data) removedKeys.push(`${identity.kind}:${identity.id}`);
    return record.data ? [publicRecord(record)] : [];
  });
  if (
    typeof page.moreComing !== 'boolean' ||
    (page.moreComing && typeof page.syncToken !== 'string')
  )
    throw invalidRecord();
  return { records, removedKeys, nextCursor: page.moreComing ? String(page.syncToken) : null };
}

export async function listJournalRecords(
  client: CloudKitClient,
  owner: string,
  input: z.infer<typeof recordList>
) {
  const page = await journalPage(client, owner, input.cursor, input.limit);
  return {
    items: page.records.filter((item) => item.kind === input.kind),
    nextCursor: page.nextCursor,
  };
}

function changeOperation(
  kind: RecordKind,
  recordId: string,
  data: CloudObject | null,
  current?: JournalRecord
) {
  const change = {
    recordName: journalName(kind, recordId).name,
    recordType: 'MirrorRecord',
    ...(current ? { recordChangeTag: current.version } : {}),
    fields: {
      modifiedAt: {
        value: Math.max(Date.now(), (current?.modifiedAt ?? 0) + 1),
        type: 'TIMESTAMP',
      },
      appendOnly: { value: 0, type: 'INT64' },
      ...(data ? { payload: { value: encodePayload(data), type: 'BYTES' } } : {}),
    },
  };
  // Replacing without payload creates the same persistent tombstone as iOS.
  return { operationType: current ? 'replace' : 'create', record: change };
}

async function writeOperations(
  client: CloudKitClient,
  owner: string,
  operations: ReturnType<typeof changeOperation>[]
) {
  const response = await client.request('records/modify', {
    zoneID: zone,
    atomic: true,
    operations,
  });
  const results = asObjects(response.records);
  if (results.length !== operations.length) throw invalidRecord();
  return results.map((row, index) => {
    checkCloudKitError(row);
    if (row.zoneID) validateJournalZone(row.zoneID, owner);
    const identity = recordIdentity(row);
    if (!identity || row.recordName !== operations[index]!.record.recordName) throw invalidRecord();
    const decoded = decodeRecord(identity.kind, identity.id, row);
    return publicRecord(decoded);
  });
}

function sameData(a: CloudObject, b: CloudObject) {
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return JSON.stringify(value.map(canonical));
    if (value && typeof value === 'object') {
      return JSON.stringify(
        Object.entries(value)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, item]) => [key, canonical(item)])
      );
    }
    return JSON.stringify(value);
  };
  return canonical(a) === canonical(b);
}

function requireVersion(current: JournalRecord | null, expected: string) {
  if (!current || current.version !== expected) {
    throw new CloudKitError(
      'conflict',
      'The record changed. Read it again before updating or deleting.'
    );
  }
  return current;
}

export async function createJournalRecord(
  client: CloudKitClient,
  owner: string,
  input: z.infer<typeof recordCreate>
) {
  const key = journalName(input.kind, input.id);
  const data = validateRecord(input.kind, key.id, input.data);
  let current: JournalRecord | null;
  try {
    current = await lookup(client, owner, input.kind, key.id);
  } catch (error) {
    if (!(error instanceof CloudKitError && error.code === 'zone_not_found')) throw error;
    await ensureJournalZone(client, owner);
    current = await lookup(client, owner, input.kind, key.id);
  }
  if (current) {
    if (current.data && sameData(current.data, data)) return publicRecord(current);
    throw new CloudKitError('conflict', 'This record ID already exists. Read it before updating.');
  }
  const [record] = await writeOperations(client, owner, [
    changeOperation(input.kind, key.id, data),
  ]);
  if (!record) throw invalidRecord();
  return record;
}

function scaleNutrition(value: z.infer<typeof nutrients>, servings: number) {
  return Object.fromEntries(Object.entries(value).map(([key, amount]) => [key, amount * servings]));
}

async function foodEntryPatch(
  client: CloudKitClient,
  owner: string,
  current: CloudObject,
  patch: CloudObject
) {
  if (patch.nutrients || (patch.servings === undefined && patch.foodID === undefined)) return patch;
  const entry = schemas.foodEntry.parse(fieldsOnly('foodEntry', current));
  const servings = typeof patch.servings === 'number' ? patch.servings : entry.servings;
  const foodId = String(patch.foodID ?? entry.foodID).toLowerCase();
  const food = await lookup(client, owner, 'food', foodId);
  if (food?.data) {
    const saved = schemas.food.parse(fieldsOnly('food', food.data));
    return { ...patch, foodName: saved.name, nutrients: scaleNutrition(saved.nutrients, servings) };
  }
  if (foodId !== entry.foodID.toLowerCase())
    throw new CloudKitError('invalid_input', 'Supply nutrition for the new one-off food.');
  return {
    ...patch,
    nutrients: scaleNutrition(entry.nutrients, servings / Math.max(entry.servings, 0.0001)),
  };
}

export async function updateJournalRecord(
  client: CloudKitClient,
  owner: string,
  input: z.infer<typeof recordUpdate>
) {
  const key = journalName(input.kind, input.id);
  const patch = schemas[input.kind].partial().parse(input.data) as CloudObject;
  const current = requireVersion(
    await lookup(client, owner, input.kind, key.id),
    input.expectedVersion
  );
  const validated = validateRecord(input.kind, key.id, {
    ...(current.data ? fieldsOnly(input.kind, current.data) : {}),
    ...(input.kind === 'foodEntry' && current.data
      ? await foodEntryPatch(client, owner, current.data, patch)
      : patch),
  });
  // Preserve native fields added by later versions while accepting only known fields from MCP.
  const data = { ...current.data, ...validated };
  const [record] = await writeOperations(client, owner, [
    changeOperation(input.kind, key.id, data, current),
  ]);
  if (!record) throw invalidRecord();
  return record;
}

export async function deleteJournalRecord(
  client: CloudKitClient,
  owner: string,
  input: z.infer<typeof recordDelete>
) {
  if (singleton[input.kind])
    throw new CloudKitError('invalid_input', 'Update singleton settings instead of deleting them.');
  const key = journalName(input.kind, input.id);
  const current = requireVersion(
    await lookup(client, owner, input.kind, key.id),
    input.expectedVersion
  );
  if (!current.data) return publicRecord(current);
  const [record] = await writeOperations(client, owner, [
    changeOperation(input.kind, key.id, null, current),
  ]);
  if (!record) throw invalidRecord();
  return record;
}

export async function logSavedFood(
  client: CloudKitClient,
  owner: string,
  input: z.infer<typeof savedFoodLog>
) {
  const entryId = input.id.toLowerCase();
  const existing = await lookup(client, owner, 'foodEntry', entryId);
  if (existing) {
    const entry = existing.data;
    if (
      entry &&
      String(entry.foodID).toLowerCase() === input.foodId.toLowerCase() &&
      entry.servings === input.servings &&
      entry.meal === input.meal &&
      entry.timestamp === normalizeDate(input.timestamp)
    ) {
      return publicRecord(existing);
    }
    throw new CloudKitError('conflict', 'This entry ID already exists. Read it before updating.');
  }
  const food = await lookup(client, owner, 'food', input.foodId.toLowerCase());
  if (!food?.data || food.data.isArchived)
    throw new CloudKitError('not_found', 'Choose an active saved food.');
  const item = schemas.food.parse(fieldsOnly('food', food.data));
  const nutrition = scaleNutrition(item.nutrients, input.servings);
  const data = validateRecord('foodEntry', entryId, {
    foodID: food.id.toUpperCase(),
    foodName: item.name,
    meal: input.meal,
    timestamp: input.timestamp,
    servings: input.servings,
    nutrients: nutrition,
    isPackaged: item.isPackaged,
    labels: item.labels,
  });
  const updatedFood = { ...food.data, lastUsedAt: normalizeDate(input.timestamp) };
  const [entry] = await writeOperations(client, owner, [
    changeOperation('foodEntry', entryId, data),
    changeOperation('food', food.id, updatedFood, food),
  ]);
  if (!entry) throw invalidRecord();
  return entry;
}
