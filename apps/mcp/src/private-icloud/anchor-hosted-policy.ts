import { z } from "zod";
import { isAnchorHostedCalendarName, parseAnchorHostedCalendar } from "./anchor-hosted-calendar-policy.js";
import { CloudKitError } from "./cloudkit.js";
import { hostedEpoch as uuid } from "./hosted-proof.js";
import type { ProductTool } from "./worker.js";
import { anchorParityTools } from "./anchor-native-policy.js";
import { anchorHostedRecordUUID } from "./anchor-hosted-records.js";
import { quarterKinds, quarterRecordIdentity, quarterActions, deleteScheduleOccurrence, nativeActivityAttribution, quarterReviewInput, quarterReviewItemsInput, categoryDriftInput } from "./anchor-quarter-goal-policy.js";

export const anchorHostedKind = z.enum(["savedTag","project","goal","planBlock","scheduleTemplate","focusSession","distraction",
  "habitCompletion","dayPlanConfirmation","preferences","plannerPreference","machineActivityDay","divergenceEvent",
  "threeThing","checklistItem","checklistCheck","checklistNumber","actualEntry","plannerCheckIn","timerState",...quarterKinds]);
const title = z.string().trim().min(1).max(240);
const actionIdentity = { requestId:uuid,confirm:z.literal(true) };
const base = {...actionIdentity,expectedVersion:uuid.nullable() };
const record = { ...base,id:uuid };
const style = { tintIndex:z.number().int().min(0).max(15),symbolName:z.string().min(1).max(100) };
const day = { day:z.iso.date(),timeZone:z.string().min(1).max(100).refine(value=>{
  try { new Intl.DateTimeFormat("en",{timeZone:value}); return true; } catch { return false; }
}) };
const plannerDay = {...actionIdentity,...day,expectedVersion:z.string().regex(/^[a-f0-9]{64}$/u)};
const slot = {...day,slot:z.number().int().min(0).max(2)};
const tags = z.array(uuid).max(50).refine(values=>new Set(values).size===values.length);
const distractionKind=z.enum(["message","notification","person","meeting","email","wanderingThought","rabbitHole","socialFeed","entertainment","otherWork","chore","bodily","environment","other"]);
const deleteActual=z.strictObject({...record,action:z.literal("delete_actual_entry"),expectedVersion:uuid});
const deleteTimeLog=z.strictObject({...record,action:z.literal("delete_time_log"),expectedVersion:uuid});
const deletePlanBlock=z.strictObject({...record,expectedVersion:uuid,action:z.literal("delete_plan_block")});
const saveTemplate=z.strictObject({...record,...day,action:z.literal("save_schedule_template"),title,projectID:uuid.nullable(),
  kindRaw:z.enum(["focus","routine","commitment","rest","enjoyment"]),flexibilityRaw:z.enum(["fixed","flexible","optional"]),
  startMinutesFromMidnight:z.number().int().min(0).max(1439),plannedSeconds:z.number().int().min(60).max(86400),
  weekdayMask:z.number().int().min(0).max(127),isBehaviorHabit:z.boolean(),habitUsesSuggestedTime:z.boolean()});
const archiveTemplate=z.strictObject({...record,...day,action:z.literal("archive_schedule_template"),expectedVersion:uuid});
const reconcileTemplate=z.strictObject({...record,...day,action:z.literal("reconcile_schedule_template"),expectedVersion:uuid});
const nativeRetentionSchemas:Record<string,z.ZodType<object>>={
  delete_actual_entry:deleteActual.extend({preservePrivate:z.literal(true)}),
  delete_time_log:deleteTimeLog.extend({preservePrivate:z.literal(true)}),
  delete_plan_block:deletePlanBlock.extend({preservePrivate:z.literal(true)}),
  delete_schedule_occurrence:deleteScheduleOccurrence.extend({preservePrivate:z.literal(true)}),
  save_schedule_template:saveTemplate.extend({preservePrivate:z.literal(true)}),
  archive_schedule_template:archiveTemplate.extend({preservePrivate:z.literal(true)}),
  reconcile_schedule_template:reconcileTemplate.extend({preservePrivate:z.literal(true)}),
};
const execute = z.discriminatedUnion("action",[
  z.strictObject({...record,action:z.literal("save_tag"),name:title,tintIndex:style.tintIndex}),
  z.strictObject({...record,action:z.literal("save_project"),name:title,...style}),
  z.strictObject({...record,action:z.literal("save_goal"),title,...style,themeRaw:z.enum(["building","writing","learning","planning","communication","admin","creative","other"]).nullable()}),
  z.strictObject({...record,expectedVersion:uuid,action:z.literal("archive_metadata"),kind:z.enum(["savedTag","project","goal"])}),
  z.strictObject({...record,action:z.literal("save_plan_block"),title,plannedStart:z.iso.datetime({offset:true}),plannedSeconds:z.number().int().min(60).max(86400),
    kindRaw:z.enum(["focus","routine","commitment","rest","enjoyment"]),flexibilityRaw:z.enum(["fixed","flexible","optional"]),projectID:uuid.nullable(),privateDeletionProtected:z.literal(true).optional()}),
  deletePlanBlock,
  z.strictObject({...base,...slot,action:z.literal("set_three_thing_title"),title:z.string().trim().max(240)}),
  z.strictObject({...base,...slot,action:z.literal("set_three_thing_done"),checked:z.boolean()}),
  z.strictObject({...record,action:z.literal("add_checklist_item"),kind:z.enum(["checkbox","number"]),title}),
  z.strictObject({...record,action:z.literal("rename_checklist_item"),title}),
  z.strictObject({...record,action:z.literal("archive_checklist_item")}),
  z.strictObject({...base,...day,action:z.literal("set_checklist_checked"),itemID:uuid,expectedItemVersion:uuid,checked:z.boolean()}),
  z.strictObject({...base,...day,action:z.literal("set_checklist_number"),itemID:uuid,expectedItemVersion:uuid,value:z.number().finite().nullable()}),
  z.strictObject({...record,action:z.literal("update_session_metadata"),intent:z.string().trim().max(240),projectID:uuid.nullable(),tagIDStrings:tags}),
  z.strictObject({...record,action:z.literal("update_distraction_metadata"),tagIDStrings:tags,
    kind:distractionKind.optional(),handled:z.boolean()}),
  z.strictObject({...record,action:z.literal("save_actual_entry"),title,start:z.iso.datetime({offset:true}),end:z.iso.datetime({offset:true}),privateDeletionProtected:z.literal(true).optional()}),
  z.strictObject({...record,action:z.literal("save_planner_check_in"),expectedBlockVersion:uuid,outcome:z.enum(["Successful","Unsuccessful"])}),
  deleteActual,
  z.strictObject({...record,action:z.literal("save_time_log"),expectedReviewVersion:uuid.nullable(),privateDeletionProtected:z.literal(true).optional(),
    title,start:z.iso.datetime({offset:true}),end:z.iso.datetime({offset:true}).nullable(),kindRaw:z.enum(["focus","routine","commitment","rest","enjoyment"]),projectID:uuid.nullable()}),
  deleteTimeLog,
  z.strictObject({...plannerDay,action:z.literal("set_habit_completed"),habitID:uuid,checked:z.boolean()}),
  z.strictObject({...plannerDay,action:z.literal("place_habit"),habitID:uuid,id:uuid,plannedStart:z.iso.datetime({offset:true}),plannedSeconds:z.number().int().min(60).max(86400)}),
  z.strictObject({...plannerDay,action:z.literal("record_day_confirmation"),decision:z.enum(["usual","adjusted","later"])}),
  z.strictObject({...actionIdentity,...day,action:z.literal("materialize_day")}),
  saveTemplate,
  archiveTemplate,
  reconcileTemplate,
  z.strictObject({...actionIdentity,...day,action:z.literal("copy_day"),targetDay:z.iso.date(),ids:z.array(uuid).max(20).optional()}),
  z.strictObject({...record,action:z.literal("restore_metadata"),expectedVersion:uuid,kind:z.enum(["savedTag","project","goal"])}),
  z.strictObject({...record,action:z.literal("save_preferences"),appearanceRaw:z.enum(["system","light","dark"]),
    timetableStartHour:z.number().int().min(0).max(23),timetableEndHour:z.number().int().min(1).max(24),
    timetableShowsLivedTrace:z.boolean(),timetableDimsFinished:z.boolean()})
    .refine(args=>args.timetableStartHour<args.timetableEndHour),
  z.strictObject({...base,action:z.literal("set_planner_preference"),id:z.enum(["timetableHourHeight","timetableGridMinutes","plannerReminderLeadMinutes"]),value:z.number().describe("timetableHourHeight: 44, 56, 84; timetableGridMinutes: 5, 10, 15, 30; plannerReminderLeadMinutes: -1, 0, 1, 5, 10, 15, 30.")})
    .refine(args=>({timetableHourHeight:[44,56,84],timetableGridMinutes:[5,10,15,30],plannerReminderLeadMinutes:[-1,0,1,5,10,15,30]})[args.id].includes(args.value)),
  ...quarterActions,
]);
const expected = z.string().min(1).max(256);
const timerBase = {requestId:uuid,confirm:z.literal(true),expectedTimerVersion:expected};
const active = {...timerBase,sessionID:uuid,expectedSessionVersion:expected};
const timerCommand = z.discriminatedUnion("action",[
  z.strictObject({...timerBase,action:z.literal("start_focus"),sessionID:uuid,intent:title,minutes:z.number().int().min(0).max(1440),
    goalID:uuid.optional(),projectID:uuid.optional(),tagIDStrings:tags.optional(),planBlockID:uuid.optional(),expectedPlanVersion:expected.optional()}),
  z.strictObject({...active,action:z.literal("pause_focus")}),
  z.strictObject({...active,action:z.literal("resume_focus")}),
  z.strictObject({...active,action:z.literal("extend_focus"),minutes:z.number().int().min(1).max(1440)}),
  z.strictObject({...active,action:z.literal("end_focus")}),
  z.strictObject({...active,action:z.literal("dismiss_capture")}),
  z.strictObject({...active,action:z.literal("record_distraction"),distractionID:uuid,kind:distractionKind.optional(),tagIDStrings:tags.optional(),didReturnToFocus:z.boolean()}),
]);
export const anchorHostedPlannerDayInput=z.strictObject({...day,habitID:uuid.optional()});
export const anchorHostedAnalyticsSpec=anchorParityTools.anchor_get_native_analytics!;
function canonicalHostedReadKey(kind:z.infer<typeof anchorHostedKind>,id:string) {
  const exact=quarterKinds.find(value=>value===kind);
  return !exact||quarterRecordIdentity(exact,id,null);
}
// The Watch start screen needs only the existing safe legacy Goal definitions.
// Keep the signed-native read distinct from the wider delegated MCP list schema.
export const anchorHostedNativeGoalListInput=z.strictObject({kind:z.literal("goal"),
  afterID:z.union([anchorHostedRecordUUID,z.literal("")]).optional(),limit:z.number().int().min(1).max(20).optional()});
const schemas = {
  anchor_hosted_get_record: z.strictObject({kind:anchorHostedKind,id:z.string().min(1).max(128)})
    .refine(args=>canonicalHostedReadKey(args.kind,args.id)),
  anchor_hosted_list_records: z.strictObject({kind:anchorHostedKind,afterID:z.string().max(128).optional(),limit:z.number().int().min(1).max(20).optional()})
    .refine(args=>args.afterID===undefined||canonicalHostedReadKey(args.kind,args.afterID)),
  anchor_hosted_execute:execute,
  anchor_hosted_get_planner_day:anchorHostedPlannerDayInput,
  anchor_hosted_get_analytics:anchorHostedAnalyticsSpec.schema,
  anchor_hosted_get_quarter_goal_review:quarterReviewInput,
  anchor_hosted_list_quarter_review_items:quarterReviewItemsInput,
  anchor_hosted_get_category_drift:categoryDriftInput,
  anchor_hosted_timer_status:z.strictObject({}),
  anchor_hosted_timer_command:timerCommand,
};
export const anchorHostedJournalTools = new Set(Object.keys(schemas));

export function parseAnchorHostedTool(name:string,args:unknown,native=false):object {
  if(native&&isAnchorHostedCalendarName(name))return parseAnchorHostedCalendar(name,args);
  if(native&&name==="anchor_hosted_list_records")return anchorHostedNativeGoalListInput.parse(args);
  if(native&&name==="anchor_hosted_execute"&&args&&typeof args==="object"&&(args as {action?:unknown}).action==="set_quarter_activity_attributions") {
    return nativeActivityAttribution.parse(args);
  }
  if(native&&name==="anchor_hosted_execute"&&args&&typeof args==="object"&&Object.hasOwn(args,"preservePrivate")) {
    const action=(args as {action?:unknown}).action;
    if(typeof action==="string"&&Object.hasOwn(nativeRetentionSchemas,action))return nativeRetentionSchemas[action]!.parse(args);
  }
  if(name==="anchor_hosted_get_analytics")return anchorHostedAnalyticsSpec.parse(args);
  const schema = Object.hasOwn(schemas,name) ? schemas[name as keyof typeof schemas] : undefined;
  if (!schema) throw new CloudKitError("unsupported","This operation is unavailable for hosted Anchor.");
  return schema.parse(args) as object;
}
function tool(description:string,schema:z.ZodType,write:boolean,destructive=false):ProductTool {
  return {description,schema:z.toJSONSchema(schema),write,destructive,async call(){
    throw new CloudKitError("unavailable","Hosted Anchor authority is unavailable.");
  }};
}
export const anchorHostedTools:Record<string,ProductTool> = {
  anchor_hosted_get_record:tool("Read the exact approved structured hosted Anchor record and version; no notes, remembered title rules or private integration identifiers. Use weekly review tools for freshness of derived attributions.",schemas.anchor_hosted_get_record,false),
  anchor_hosted_list_records:tool("Page approved structured hosted Anchor records by kind and exact cursor.",schemas.anchor_hosted_list_records,false),
  anchor_hosted_execute:tool("Apply a confirmed versioned structured planner/history or quarterly Goals action. Preserve the request ID for exact retries. Delete a routine occurrence using its original local day and exact exclusion version; this suppresses rematerialization. Quarterly goal links apply to a selected safe item only; remembered title rules remain native. Materialize one selected local day in batches of at most 20 occurrences; use a new request ID for continuation only when the applied receipt has hasMore=true. Copy selected source-day blocks in atomic batches. Synced preferences update stored settings; physical notification delivery remains device-specific.",execute,true,true),
  anchor_hosted_get_planner_day:tool("Read the exact hosted local planner day, optional habit/completion/placed block or confirmation, and current version for an authorized structured change.",schemas.anchor_hosted_get_planner_day,false),
  anchor_hosted_get_analytics:tool("Read bounded hosted focus and distraction analytics over a half-open range of at most 366 days. Choose a metric and follow nextOffset. Private notes and recurring keywords are excluded.",schemas.anchor_hosted_get_analytics,false),
  anchor_hosted_get_quarter_goal_review:tool("Read the selected Monday-start week of structured quarterly goal progress and recorded time. The result distinguishes current native-derived attribution, review, missing and stale labels; time shared by overlapping distinct attributions is counted once. Read goal records for outcomes and commitments. Follow nextOffset.",quarterReviewInput,false),
  anchor_hosted_list_quarter_review_items:tool("Page approved weekly planner, recorded activity, Three Things and structured checklist review items with exact versions. Item-level links and current derived labels are distinct. Private text checklist items, remembered title rules, notes and provider identities are excluded. Use onlyNeedsReview to filter unresolved items.",quarterReviewItemsInput,false),
  anchor_hosted_get_category_drift:tool("Read deterministic category-based planned versus recorded time, missing records, timing shifts, added and recovered time over a bounded half-open range of at most 366 days. Missing records remain unknown. Private notes and external provider identities are excluded.",categoryDriftInput,false),
  anchor_hosted_timer_status:tool("Read the hosted logical timer and any due transition. Physical device state is separate.",schemas.anchor_hosted_timer_status,false),
  anchor_hosted_timer_command:tool("Apply a confirmed logical timer action against exact versions. The receipt does not confirm physical capture, Focus mode or integration effects.",timerCommand,true,true),
};
