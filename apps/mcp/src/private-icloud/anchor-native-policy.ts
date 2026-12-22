import { z } from "zod";
import { CloudKitError } from "./cloudkit.js";
import type { ExecutionToolSpec } from "./execution.js";

export const anchorParityGroup = "anchor-command-parity";
const uuid = z.uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const date = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });
const boundedText = z.string().max(12_000);
const title = z.string().trim().min(1).max(240);
const integer = z.number().int().safe();
const nonnegative = integer.min(0);
const seconds = z.number().finite().nonnegative();
const nullableID = uuid.nullable();
const nullableDate = timestamp.nullable();
const tagIDs = z.array(uuid).max(50).refine(values => new Set(values.map(value => value.toUpperCase())).size === values.length);
const readTagIDs = z.array(uuid).max(512); // Legacy local rows may exceed the current edit limit.
const distractionKind = z.enum(["message", "notification", "person", "meeting", "email", "wanderingThought", "rabbitHole", "socialFeed",
  "entertainment", "otherWork", "chore", "bodily", "environment", "other"]);
const blockKind = z.enum(["focus", "routine", "commitment", "rest", "enjoyment"]);
const flexibility = z.enum(["fixed", "flexible", "optional"]);
const blockState = z.enum(["planned", "inProgress", "completed", "skipped", "moved"]);
const goalTheme = z.enum(["building", "writing", "learning", "planning", "communication", "admin", "creative", "other"]);
const dayVersion = z.strictObject({ dayKey: date, expectedVersion: hash });
const checklistItem = dayVersion.extend({ itemID: uuid });
const timeZone = z.string().min(1).max(100).refine(value => {
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
});
const actualEntry = z.strictObject({ entryID: uuid, title, startedAt: timestamp, endedAt: timestamp });
const timeLog = z.strictObject({ blockID: uuid, title, startedAt: timestamp, endedAt: timestamp.nullable(),
  kind: blockKind, projectID: nullableID.optional() });
const plannerDay = dayVersion.extend({ timeZone });
function localDay(value: string, zone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date(value));
  return ["year", "month", "day"].map(part => parts.find(item => item.type === part)?.value).join("-");
}

/** Exact typed commands implemented by the corresponding native releases.
 * The read capability is a build marker in the signed heartbeat. Old clients
 * advertising anchor_execute_command alone cannot receive these commands. */
export const anchorParityActionArgs = {
  set_three_thing_title: dayVersion.extend({ slot: integer.min(0).max(2), title: z.string().max(240) }),
  set_three_thing_done: dayVersion.extend({ slot: integer.min(0).max(2), checked: z.boolean() }),
  update_session_metadata: z.strictObject({ sessionID: uuid, intent: z.string().max(240), projectID: uuid.optional().nullable(), tagIDStrings: tagIDs, expectedVersion: hash }),
  update_distraction_metadata: z.strictObject({ distractionID: uuid, tagIDStrings: tagIDs, distractionKind: distractionKind.optional(), handled: z.boolean(), expectedVersion: hash }),
  add_checklist_item: checklistItem.extend({ title, checklistKind: z.enum(["checkbox", "number"]) }),
  rename_checklist_item: checklistItem.extend({ title }),
  remove_checklist_item: checklistItem,
  set_checklist_checked: checklistItem.extend({ checked: z.boolean() }),
  set_checklist_number: checklistItem.extend({ number: z.number().finite().nullable() }),
  create_actual_entry: actualEntry.refine(args => Date.parse(args.endedAt) > Date.parse(args.startedAt)),
  update_actual_entry: actualEntry.extend({ expectedVersion: hash }).refine(args => Date.parse(args.endedAt) > Date.parse(args.startedAt)),
  delete_actual_entry: z.strictObject({ entryID: uuid, expectedVersion: hash }),
  create_time_log: timeLog.refine(args => args.endedAt === null || Date.parse(args.endedAt) > Date.parse(args.startedAt)),
  update_time_log: timeLog.extend({ expectedUpdatedAt: timestamp }).refine(args => args.endedAt === null || Date.parse(args.endedAt) > Date.parse(args.startedAt)),
  delete_time_log: z.strictObject({ blockID: uuid, expectedUpdatedAt: timestamp }),
  set_habit_completed: plannerDay.extend({ habitID: uuid, checked: z.boolean() }),
  place_habit: plannerDay.extend({ habitID: uuid, blockID: uuid, plannedStart: timestamp, plannedSeconds: integer.min(60).max(86_400) })
    .refine(args => localDay(args.plannedStart, args.timeZone) === args.dayKey),
  record_day_confirmation: plannerDay.extend({ decision: z.enum(["usual", "adjusted", "later"]) }),
  save_planner_check_in: z.strictObject({ blockID: uuid, outcome: z.enum(["Successful", "Unsuccessful"]), expectedUpdatedAt: timestamp, expectedVersion: hash.nullable() }),
};
type ParityAction = keyof typeof anchorParityActionArgs;
const parityCapabilities: Record<ParityAction, string> = {
  set_three_thing_title: "anchor_get_three_things",
  set_three_thing_done: "anchor_get_three_things",
  update_session_metadata: "anchor_get_native_records",
  update_distraction_metadata: "anchor_get_native_records",
  add_checklist_item: "anchor_get_checklist",
  rename_checklist_item: "anchor_get_checklist",
  remove_checklist_item: "anchor_get_checklist",
  set_checklist_checked: "anchor_get_checklist",
  set_checklist_number: "anchor_get_checklist",
  create_actual_entry: "anchor_get_planner_day",
  update_actual_entry: "anchor_get_planner_day",
  delete_actual_entry: "anchor_get_planner_day",
  create_time_log: "anchor_get_planner_day",
  update_time_log: "anchor_get_planner_day",
  delete_time_log: "anchor_get_planner_day",
  set_habit_completed: "anchor_get_planner_day",
  place_habit: "anchor_get_planner_day",
  record_day_confirmation: "anchor_get_planner_day",
  save_planner_check_in: "anchor_get_planner_day",
};
export function anchorParityCapability(action: string): string | undefined {
  return Object.hasOwn(parityCapabilities, action) ? parityCapabilities[action as ParityAction] : undefined;
}

/** Hosted record projections are closed objects. These are the same approved
 * safe scalar fields the native read adapter produces. Never forward opaque
 * SwiftData/continuity payloads, raw private notes, keyword or integration IDs. */
export const anchorSafeRecordFields = {
  savedTag: z.strictObject({ name: boundedText, createdAt: timestamp, archivedAt: nullableDate, tintIndex: integer }),
  project: z.strictObject({ name: boundedText, createdAt: timestamp, archivedAt: nullableDate, tintIndex: integer, symbolName: boundedText }),
  goal: z.strictObject({ title: boundedText, createdAt: timestamp, archivedAt: nullableDate, tintIndex: integer, symbolName: boundedText, themeRaw: goalTheme.nullable() }),
  planBlock: z.strictObject({
    title: boundedText, plannedStart: timestamp, plannedSeconds: nonnegative, kindRaw: blockKind,
    flexibilityRaw: flexibility, stateRaw: blockState, updatedAt: timestamp, projectID: nullableID, templateID: nullableID,
    templateOccurrenceDay: nullableDate, isTemplateOverride: z.boolean(), sessionID: nullableID,
    actualStartedAt: nullableDate, actualEndedAt: nullableDate, isUnplannedTimeLog: z.boolean(),
  }),
  scheduleTemplate: z.strictObject({
    title: boundedText, projectID: nullableID, createdAt: timestamp, updatedAt: timestamp, archivedAt: nullableDate,
    startMinutesFromMidnight: nonnegative, plannedSeconds: nonnegative, weekdayMask: nonnegative,
    kindRaw: blockKind, flexibilityRaw: flexibility, isBehaviorHabit: z.boolean(), habitUsesSuggestedTime: z.boolean(),
    habitVersion: nonnegative, graduatedAt: nullableDate, habitLevelStartedAt: nullableDate,
  }),
  focusSession: z.strictObject({
    startedAt: timestamp, endedAt: nullableDate, plannedSeconds: nonnegative, bankedSeconds: seconds,
    runningSince: nullableDate, stateRaw: z.enum(["running", "paused", "finished"]), endReasonRaw: z.enum(["completed", "endedEarly", "abandoned"]).nullable(), pausedAt: nullableDate,
    intent: boundedText, computerActiveSeconds: seconds, computerAwaySeconds: seconds,
    goalID: nullableID, projectID: nullableID, tagIDStrings: readTagIDs,
  }),
  distraction: z.strictObject({
    capturedAt: timestamp, kindRaw: distractionKind.nullable(), kindConfidence: z.number().finite(),
    kindIsUserSet: z.boolean(), offsetSeconds: seconds, didReturnToFocus: z.boolean(),
    handledAt: nullableDate, sessionID: nullableID, tagIDStrings: readTagIDs,
  }),
  habitCompletion: z.strictObject({ habitID: uuid, day: timestamp, isCompleted: z.boolean(), completedAt: nullableDate, createdAt: timestamp, updatedAt: timestamp }),
  dayPlanConfirmation: z.strictObject({ day: timestamp, decisionRaw: z.enum(["usual", "adjusted", "later"]), confirmedAt: nullableDate, deferredAt: nullableDate, updatedAt: timestamp }),
  preferences: z.strictObject({
    appearanceRaw: z.enum(["system", "light", "dark"]), timetableStartHour: integer, timetableEndHour: integer,
    timetableShowsLivedTrace: z.boolean(), timetableDimsFinished: z.boolean(), updatedAt: timestamp,
  }),
  machineActivityDay: z.strictObject({ day: timestamp, activeSeconds: seconds, trackedSeconds: seconds, createdAt: timestamp }),
  divergenceEvent: z.strictObject({
    blockID: uuid, sessionID: nullableID, distractionID: nullableID, occurredAt: timestamp,
    kindRaw: z.enum(["estimateOverrun", "deliberateReplan", "internalPull", "externalInterruption", "humanNeed", "unknown"]),
    evidenceRaw: z.enum(["userConfirmed", "capturedInterruption", "sessionTiming", "scheduleChange", "unknown"]),
    userConfirmed: z.boolean(),
  }),
  actualEntry: z.strictObject({ title: boundedText, start: timestamp, end: timestamp, sourcePlanID: nullableID })
    .refine(data => Date.parse(data.end) > Date.parse(data.start)),
  plannerCheckIn: z.strictObject({ title: boundedText, plannedStart: timestamp, outcome: z.enum(["Successful", "Unsuccessful", "Blocked"]) }),
};
type SafeKind = keyof typeof anchorSafeRecordFields;
const nativeKind = z.enum(Object.keys(anchorSafeRecordFields) as [SafeKind, ...SafeKind[]]);
const dateField: Partial<Record<SafeKind, string>> = {
  planBlock: "plannedStart", focusSession: "startedAt", distraction: "capturedAt", habitCompletion: "day",
  dayPlanConfirmation: "day", machineActivityDay: "day", divergenceEvent: "occurredAt", actualEntry: "start", plannerCheckIn: "plannedStart",
};
const offset = integer.min(0).max(10_000);
const limit = integer.min(1).max(20);
const nativeRecordsInput = z.strictObject({
  kind: nativeKind, id: uuid.optional(), from: timestamp.optional(), to: timestamp.optional(),
  offset: offset.optional(), limit: limit.optional(),
}).refine(query => {
  if (query.id !== undefined) return query.from === undefined && query.to === undefined && query.offset === undefined && query.limit === undefined;
  if (!dateField[query.kind]) return query.from === undefined && query.to === undefined;
  if (query.from === undefined || query.to === undefined) return false;
  const duration = Date.parse(query.to) - Date.parse(query.from);
  return duration > 0 && duration <= 366 * 86_400_000;
}, "Use exact UUID, or bounded dates for historical kinds, or paging alone for metadata.");
const row = z.strictObject({ id: uuid, version: hash, data: z.unknown() });
const nativeRecordsResult = z.strictObject({ records: z.array(row).max(20), nextOffset: nonnegative.nullable() });
const plannerDayInput = z.strictObject({ day: date, timeZone, habitID: uuid.optional() });
const safeRow = <T extends z.ZodType>(data: T) => z.strictObject({ id: uuid, version: hash, data });
const plannerDayResult = z.discriminatedUnion("kind", [
  z.strictObject({ day: date, timeZone, kind: z.literal("confirmation"), version: hash, confirmation: safeRow(anchorSafeRecordFields.dayPlanConfirmation).nullable() }),
  z.strictObject({ day: date, timeZone, kind: z.literal("habit"), version: hash,
    habit: safeRow(anchorSafeRecordFields.scheduleTemplate), completion: safeRow(anchorSafeRecordFields.habitCompletion).nullable(),
    placedBlock: safeRow(anchorSafeRecordFields.planBlock).nullable(),
  }),
]);
const threeThingsInput = z.strictObject({ day: date });
const threeThingsResult = z.strictObject({ day: date, version: hash, things: z.array(z.strictObject({
  slot: integer.min(0).max(2), id: uuid, title: boundedText, isDone: z.boolean(),
})).max(3) });
const checklistInput = z.strictObject({ day: date, offset: offset.optional(), limit: limit.optional() });
const checklistResult = z.strictObject({
  day: date, version: hash, nextOffset: nonnegative.nullable(), items: z.array(z.strictObject({
    id: uuid, title: boundedText, kind: z.enum(["checkbox", "number"]), isArchived: z.boolean(),
    checked: z.boolean().nullable(), number: z.number().finite().nullable(),
  }).refine(item => item.kind === "checkbox" ? item.checked !== null && item.number === null : item.checked === null)).max(20),
});
const analyticsMetric = z.enum(["overview", "project", "tag", "goal", "distraction", "hour", "weekday", "day", "distractionTiming", "machinePresence"]);
const analyticsInput = z.strictObject({
  from: timestamp, to: timestamp, timeZone, metric: analyticsMetric, offset: offset.optional(), limit: limit.optional(),
}).refine(query => {
  const duration = Date.parse(query.to) - Date.parse(query.from);
  return duration > 0 && duration <= 366 * 86_400_000;
});
const workStat = z.strictObject({ label: boundedText, sessionCount: nonnegative, focusedSeconds: seconds, completedCount: nonnegative, distractionCount: nonnegative });
const rate = z.number().finite().min(0).max(1);
const analyticsFields = {
  overview: z.strictObject({
    sessionCount: nonnegative, completedCount: nonnegative, abandonedCount: nonnegative, focusedSeconds: seconds,
    distractionCount: nonnegative, parkedAndReturnedCount: nonnegative, medianSessionSeconds: seconds,
    longestSessionSeconds: seconds, uninterruptedSessionCount: nonnegative, deepSessionCount: nonnegative,
    currentStreakDays: nonnegative, bestStreakDays: nonnegative, completionRate: rate, recoveryRate: rate,
    interruptionsPerHour: seconds, uninterruptedRate: rate,
  }),
  project: workStat,
  tag: workStat,
  goal: z.strictObject({ title: boundedText, theme: goalTheme.optional(), sessionCount: nonnegative, focusedSeconds: seconds,
    distractionCount: nonnegative, completedCount: nonnegative }),
  distraction: z.strictObject({ kind: distractionKind, count: nonnegative, brokeSessionCount: nonnegative, medianOffsetSeconds: seconds }),
  hour: z.strictObject({ hour: integer.min(0).max(23), focusedSeconds: seconds, distractionCount: nonnegative }),
  weekday: z.strictObject({ weekday: integer.min(1).max(7), focusedSeconds: seconds, sessionCount: nonnegative, distractionCount: nonnegative }),
  day: z.strictObject({ day: timestamp, focusedSeconds: seconds, sessionCount: nonnegative, distractionCount: nonnegative }),
  distractionTiming: z.strictObject({ phase: z.enum(["early", "middle", "late"]), count: nonnegative, brokeSessionCount: nonnegative }),
  machinePresence: z.strictObject({ activeSeconds: seconds, trackedSeconds: seconds, untrackedSeconds: seconds, trackedRate: rate }),
};
const analyticsResult = z.strictObject({
  metric: analyticsMetric, from: timestamp, to: timestamp, timeZone, rows: z.array(z.unknown()).max(20), nextOffset: nonnegative.nullable(),
});
function badReceipt() { return new CloudKitError("invalid_response", "The native Anchor receipt does not match the requested operation."); }
function uniqueIDs(rows: readonly { id: string }[]) {
  if (new Set(rows.map(item => item.id.toUpperCase())).size !== rows.length) throw badReceipt();
}
function validatePage(count: number, next: number | null, start: number, maximum: number) {
  if (count > maximum || next !== null && (count === 0 || next !== start + count)) throw badReceipt();
}
export const anchorParityTools: Record<string, ExecutionToolSpec> = {
  anchor_get_native_analytics: {
    description: "Read bounded native focus analytics over a half-open date range (max 366 days) in one time zone. Choose the metric and follow nextOffset for paging. Recurring private keywords and note content are excluded.",
    schema: analyticsInput, write: false, qualificationGroup: anchorParityGroup,
    parse: args => analyticsInput.parse(args), operationKey: () => null,
    validateResult(args, result, state) {
      const query = analyticsInput.parse(args), receipt = analyticsResult.parse(result);
      if (state !== "read" || receipt.metric !== query.metric || receipt.from !== query.from || receipt.to !== query.to || receipt.timeZone !== query.timeZone) throw badReceipt();
      validatePage(receipt.rows.length, receipt.nextOffset, query.offset ?? 0, query.limit ?? 10);
      if (["overview", "machinePresence"].includes(query.metric) && (receipt.rows.length > 1 || receipt.nextOffset !== null)) throw badReceipt();
      for (const row of receipt.rows) analyticsFields[query.metric].parse(row);
    },
  },
  anchor_get_native_records: {
    description: "Read explicitly approved native planner/history fields. Use a UUID for exact reads; history lists use a bounded half-open ISO timestamp range. Follow nextOffset for paging. Private notes and integration identifiers are excluded.",
    schema: nativeRecordsInput, write: false, qualificationGroup: anchorParityGroup,
    requiredCapabilities: args => ["actualEntry", "plannerCheckIn"].includes(nativeRecordsInput.parse(args).kind) ? ["anchor_get_planner_day"] : [],
    parse: args => nativeRecordsInput.parse(args), operationKey: () => null,
    validateResult(args, result, state) {
      if (state !== "read") throw badReceipt();
      const query = nativeRecordsInput.parse(args), receipt = nativeRecordsResult.parse(result);
      uniqueIDs(receipt.records);
      if (query.id !== undefined) {
        if (receipt.records.length !== 1 || receipt.records[0]!.id.toUpperCase() !== query.id.toUpperCase() || receipt.nextOffset !== null) throw badReceipt();
      } else validatePage(receipt.records.length, receipt.nextOffset, query.offset ?? 0, query.limit ?? 10);
      for (const record of receipt.records) {
        const data = anchorSafeRecordFields[query.kind].parse(record.data) as Record<string, unknown>;
        if (query.from !== undefined && query.to !== undefined) {
          const value = Date.parse(String(data[dateField[query.kind]!]));
          if (!Number.isFinite(value) || value >= Date.parse(query.to) ||
            (query.kind === "actualEntry" ? Date.parse(String(data.end)) <= Date.parse(query.from) : value < Date.parse(query.from))) throw badReceipt();
        }
      }
    },
  },
  anchor_get_planner_day: {
    description: "Read the exact local day confirmation version or habit, completion and placed block for one day and time zone. The native baseline remains private.",
    schema: plannerDayInput, write: false, qualificationGroup: anchorParityGroup,
    parse: args => plannerDayInput.parse(args), operationKey: () => null,
    validateResult(args, result, state) {
      const query = plannerDayInput.parse(args), receipt = plannerDayResult.parse(result);
      if (state !== "read" || receipt.day !== query.day || receipt.timeZone !== query.timeZone) throw badReceipt();
      if (receipt.kind === "confirmation") {
        if (query.habitID || receipt.confirmation && localDay(receipt.confirmation.data.day, query.timeZone) !== query.day) throw badReceipt();
      } else {
        if (!query.habitID || receipt.habit.id.toUpperCase() !== query.habitID.toUpperCase() || !receipt.habit.data.isBehaviorHabit) throw badReceipt();
        if (receipt.completion && (receipt.completion.data.habitID.toUpperCase() !== query.habitID.toUpperCase() ||
          localDay(receipt.completion.data.day, query.timeZone) !== query.day)) throw badReceipt();
        if (receipt.placedBlock && (receipt.placedBlock.data.templateID?.toUpperCase() !== query.habitID.toUpperCase() ||
          localDay(receipt.placedBlock.data.templateOccurrenceDay ?? receipt.placedBlock.data.plannedStart, query.timeZone) !== query.day)) throw badReceipt();
      }
    },
  },
  anchor_get_three_things: {
    description: "Read the three-things slots and exact optimistic version for the specified local day. Use that version before editing.",
    schema: threeThingsInput, write: false, qualificationGroup: anchorParityGroup,
    parse: args => threeThingsInput.parse(args), operationKey: () => null,
    validateResult(args, result, state) {
      const input = threeThingsInput.parse(args), receipt = threeThingsResult.parse(result);
      uniqueIDs(receipt.things);
      if (state !== "read" || input.day !== receipt.day || new Set(receipt.things.map(item => item.slot)).size !== receipt.things.length) throw badReceipt();
    },
  },
  anchor_get_checklist: {
    description: "Read checkbox and numeric checklist items for one local day, with exact optimistic version. Follow nextOffset for paging. Private text items are excluded.",
    schema: checklistInput, write: false, qualificationGroup: anchorParityGroup,
    parse: args => checklistInput.parse(args), operationKey: () => null,
    validateResult(args, result, state) {
      const query = checklistInput.parse(args), receipt = checklistResult.parse(result);
      uniqueIDs(receipt.items);
      if (state !== "read" || query.day !== receipt.day) throw badReceipt();
      validatePage(receipt.items.length, receipt.nextOffset, query.offset ?? 0, query.limit ?? 10);
    },
  },
};
