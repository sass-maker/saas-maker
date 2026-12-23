import { z } from "zod";
import type { anchorHostedKind } from "./anchor-hosted-policy.js";
import { hostedEpoch } from "./hosted-proof.js";
import { quarterKinds,quarterRecordSchemas,quarterRecordIdentity,hasDuplicateJsonKeys } from "./anchor-quarter-goal-policy.js";

// Match the product's strict approved projection contract at the MCP wire boundary.
// The product independently enforces identities, relationships and mutation policy.
export const anchorHostedRecordUUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
const uuid = anchorHostedRecordUUID;
const date = z.iso.datetime({ offset: true });
const nullableDate = date.nullable();
const day = z.iso.date();
const text = z.string().max(10_000);
const title = text.refine(value => value.trim().length > 0);
const nonnegative = z.number().nonnegative();
const nonnegativeInt = z.number().int().safe().nonnegative();
const kind = z.enum(['focus', 'routine', 'commitment', 'rest', 'enjoyment']);
const flexibility = z.enum(['fixed', 'flexible', 'optional']);
const blockState = z.enum(['planned', 'inProgress', 'completed', 'skipped', 'moved']);
const tags = z.array(uuid).max(500);
const distractionKind = z.enum(['message','notification','person','meeting','email','wanderingThought','rabbitHole','socialFeed','entertainment','otherWork','chore','bodily','environment','other']);
const style = { createdAt: date, archivedAt: nullableDate, tintIndex: z.number().int().min(0).max(15) };
const timed = { start: date, end: date };

/** Exact hosted-safe projections. Private fields never enter the product
 * ledger, even if a native caller accidentally supplies a whole SwiftData row. */
const schemas = {
  savedTag: z.strictObject({ name: title, ...style }),
  project: z.strictObject({ name: title, ...style, symbolName: text }),
  goal: z.strictObject({ title, ...style, symbolName: text, themeRaw: z.enum(['building','writing','learning','planning','communication','admin','creative','other']).nullable() }),
  planBlock: z.strictObject({ title, plannedStart: date, plannedSeconds: nonnegativeInt.min(60), kindRaw: kind,
    flexibilityRaw: flexibility, stateRaw: blockState, createdAt: date, updatedAt: date,
    projectID: uuid.nullable(), templateID: uuid.nullable(), templateOccurrenceDay: nullableDate, isTemplateOverride: z.boolean(),
    sessionID: uuid.nullable(), actualStartedAt: nullableDate, actualEndedAt: nullableDate, isUnplannedTimeLog: z.boolean(),
    integrationProtection: z.enum(['none','calendar','reminder','both']), privateDeletionProtected: z.boolean().optional() }),
  scheduleTemplate: z.strictObject({ title, projectID: uuid.nullable(), createdAt: date, updatedAt: date, archivedAt: nullableDate,
    startMinutesFromMidnight: z.number().int().min(0).max(1439), plannedSeconds: nonnegativeInt.min(60),
    weekdayMask: z.number().int().min(0).max(127), kindRaw: kind, flexibilityRaw: flexibility, isBehaviorHabit: z.boolean(),
    habitUsesSuggestedTime: z.boolean(), habitVersion: nonnegativeInt.min(1), graduatedAt: nullableDate,
    habitLevelStartedAt: nullableDate, lastProgressPromptedAt: nullableDate }),
  focusSession: z.strictObject({ startedAt: date, endedAt: nullableDate, plannedSeconds: nonnegativeInt, bankedSeconds: nonnegative,
    runningSince: nullableDate, stateRaw: z.enum(['running','paused','finished']), endReasonRaw: z.enum(['completed','endedEarly','abandoned']).nullable(),
    pausedAt: nullableDate, intent: text, computerActiveSeconds: nonnegative, computerAwaySeconds: nonnegative,
    goalID: uuid.nullable(), projectID: uuid.nullable(), tagIDStrings: tags }),
  distraction: z.strictObject({ capturedAt: date, kindRaw: distractionKind.nullable(), kindConfidence: z.number().min(0).max(1),
    kindIsUserSet: z.boolean(), offsetSeconds: nonnegative, didReturnToFocus: z.boolean(), handledAt: nullableDate,
    sessionID: uuid.nullable(), tagIDStrings: tags }),
  habitCompletion: z.strictObject({ habitID: uuid, day: date, isCompleted: z.boolean(), completedAt: nullableDate, createdAt: date, updatedAt: date }),
  dayPlanConfirmation: z.strictObject({ day: date, decisionRaw: z.enum(['usual','adjusted','later']), baselineHash: z.string().regex(/^[0-9a-f]{64}$/u),
    confirmedAt: nullableDate, deferredAt: nullableDate, updatedAt: date }),
  preferences: z.strictObject({ appearanceRaw: z.enum(['system','light','dark']), timetableStartHour: z.number().int().min(0).max(23),
    timetableEndHour: z.number().int().min(1).max(24), timetableShowsLivedTrace: z.boolean(), timetableDimsFinished: z.boolean(), updatedAt: date }),
  plannerPreference: z.strictObject({ value: z.number().finite() }),
  machineActivityDay: z.strictObject({ day: date, activeSeconds: nonnegative, trackedSeconds: nonnegative, createdAt: date }),
  divergenceEvent: z.strictObject({ blockID: uuid, sessionID: uuid.nullable(), distractionID: uuid.nullable(), occurredAt: date,
    kindRaw: z.enum(['estimateOverrun','deliberateReplan','internalPull','externalInterruption','humanNeed','unknown']),
    evidenceRaw: z.enum(['userConfirmed','capturedInterruption','sessionTiming','scheduleChange','unknown']), userConfirmed: z.boolean() }),
  threeThing: z.strictObject({ day, slot: z.number().int().min(0).max(2), thingID: uuid, title, isDone: z.boolean() }),
  checklistItem: z.strictObject({ title, kind: z.enum(['checkbox','number']), rank: nonnegativeInt, archived: z.boolean() }),
  checklistCheck: z.strictObject({ itemID: uuid, day, checked: z.boolean() }),
  checklistNumber: z.strictObject({ itemID: uuid, day, value: z.number().finite() }),
  actualEntry: z.strictObject({ title, ...timed, sourcePlanID: uuid.nullable(), sourceSessionID: hostedEpoch.optional(), privateDeletionProtected: z.boolean().optional() }),
  plannerCheckIn: z.strictObject({ title, plannedStart: date, outcome: z.enum(['Successful','Unsuccessful','Blocked']) }),
  timerState: z.strictObject({ activeSessionID: uuid.nullable(), planBlockID: uuid.nullable(), capturePending: z.boolean() }),
  ...quarterRecordSchemas,
} as const;

type WireRecord={kind:z.infer<typeof anchorHostedKind>;id:string;payload:string|null};
export function isSafeHostedAnchorRecord(record:WireRecord) {
  try {
    const kind=quarterKinds.find(value=>value===record.kind);
    if((kind||record.kind==="actualEntry"||record.kind==="threeThing")&&record.payload!==null&&hasDuplicateJsonKeys(record.payload))return false;
    const parsed=record.payload===null?null:schemas[record.kind].parse(JSON.parse(record.payload));
    if(kind)return quarterRecordIdentity(kind,record.id,parsed);
    if(record.kind!=="actualEntry")return true;
    const actual=parsed as z.infer<typeof schemas.actualEntry>|null;
    return uuid.safeParse(record.id).success&&(!actual?.sourceSessionID||actual.sourcePlanID===record.id);
  } catch { return false; }
}
export function projectMcpRecord<T extends WireRecord>(record:T):T {
  return record.payload===null?record:{...record,payload:JSON.stringify(schemas[record.kind].parse(JSON.parse(record.payload)))};
}
