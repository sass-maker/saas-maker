import { z } from "zod";
import { CloudKitError } from "./cloudkit.js";
import { hostedEpoch as uuid } from "./hosted-proof.js";
import type { ProductTool } from "./worker.js";

export const anchorHostedKind = z.enum(["savedTag","project","goal","planBlock","scheduleTemplate","focusSession","distraction",
  "habitCompletion","dayPlanConfirmation","preferences","plannerPreference","machineActivityDay","divergenceEvent",
  "threeThing","checklistItem","checklistCheck","checklistNumber","actualEntry","plannerCheckIn","timerState"]);
const title = z.string().trim().min(1).max(240);
const base = { requestId:uuid,confirm:z.literal(true),expectedVersion:uuid.nullable() };
const record = { ...base,id:uuid };
const style = { tintIndex:z.number().int().min(0).max(15),symbolName:z.string().min(1).max(100) };
const day = { day:z.iso.date(),timeZone:z.string().min(1).max(100) };
const slot = {...day,slot:z.number().int().min(0).max(2)};
const tags = z.array(uuid).max(50).refine(values=>new Set(values).size===values.length);
const execute = z.discriminatedUnion("action",[
  z.strictObject({...record,action:z.literal("save_tag"),name:title,tintIndex:style.tintIndex}),
  z.strictObject({...record,action:z.literal("save_project"),name:title,...style}),
  z.strictObject({...record,action:z.literal("save_goal"),title,...style,themeRaw:z.enum(["building","writing","learning","planning","communication","admin","creative","other"]).nullable()}),
  z.strictObject({...record,expectedVersion:uuid,action:z.literal("archive_metadata"),kind:z.enum(["savedTag","project","goal"])}),
  z.strictObject({...record,action:z.literal("save_plan_block"),title,plannedStart:z.iso.datetime({offset:true}),plannedSeconds:z.number().int().min(60).max(86400),
    kindRaw:z.enum(["focus","routine","commitment","rest","enjoyment"]),flexibilityRaw:z.enum(["fixed","flexible","optional"]),projectID:uuid.nullable()}),
  z.strictObject({...record,expectedVersion:uuid,action:z.literal("delete_plan_block")}),
  z.strictObject({...base,...slot,action:z.literal("set_three_thing_title"),title:z.string().trim().max(240)}),
  z.strictObject({...base,...slot,action:z.literal("set_three_thing_done"),checked:z.boolean()}),
  z.strictObject({...record,action:z.literal("add_checklist_item"),kind:z.enum(["checkbox","number"]),title}),
  z.strictObject({...record,action:z.literal("rename_checklist_item"),title}),
  z.strictObject({...record,action:z.literal("archive_checklist_item")}),
  z.strictObject({...base,...day,action:z.literal("set_checklist_checked"),itemID:uuid,expectedItemVersion:uuid,checked:z.boolean()}),
  z.strictObject({...base,...day,action:z.literal("set_checklist_number"),itemID:uuid,expectedItemVersion:uuid,value:z.number().finite().nullable()}),
  z.strictObject({...record,action:z.literal("update_session_metadata"),intent:z.string().trim().max(240),projectID:uuid.nullable(),tagIDStrings:tags}),
  z.strictObject({...record,action:z.literal("update_distraction_metadata"),tagIDStrings:tags,
    kind:z.enum(["message","notification","person","meeting","email","wanderingThought","rabbitHole","socialFeed","entertainment","otherWork","chore","bodily","environment","other"]).optional(),handled:z.boolean()}),
  z.strictObject({...record,action:z.literal("save_actual_entry"),title,start:z.iso.datetime({offset:true}),end:z.iso.datetime({offset:true})}),
  z.strictObject({...record,action:z.literal("save_planner_check_in"),expectedBlockVersion:uuid,outcome:z.enum(["Successful","Unsuccessful"])}),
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
]);
const schemas = {
  anchor_hosted_get_record: z.strictObject({kind:anchorHostedKind,id:z.string().min(1).max(128)}),
  anchor_hosted_list_records: z.strictObject({kind:anchorHostedKind,afterID:z.string().max(128).optional(),limit:z.number().int().min(1).max(20).optional()}),
  anchor_hosted_execute:execute,
  anchor_hosted_timer_status:z.strictObject({}),
  anchor_hosted_timer_command:timerCommand,
};
export const anchorHostedJournalTools = new Set(Object.keys(schemas));

export function parseAnchorHostedTool(name:string,args:unknown):object {
  const schema = Object.hasOwn(schemas,name) ? schemas[name as keyof typeof schemas] : undefined;
  if (!schema) throw new CloudKitError("unsupported","This operation is unavailable for hosted Anchor.");
  return schema.parse(args);
}
function tool(description:string,schema:z.ZodType,write:boolean,destructive=false):ProductTool {
  return {description,schema:z.toJSONSchema(schema),write,destructive,async call(){
    throw new CloudKitError("unavailable","Hosted Anchor authority is unavailable.");
  }};
}
export const anchorHostedTools:Record<string,ProductTool> = {
  anchor_hosted_get_record:tool("Read the exact approved structured hosted Anchor record and version; no notes or private integration identifiers.",schemas.anchor_hosted_get_record,false),
  anchor_hosted_list_records:tool("Page approved structured hosted Anchor records by kind and exact cursor.",schemas.anchor_hosted_list_records,false),
  anchor_hosted_execute:tool("Apply a confirmed versioned structured planner/history action. Preserve the request ID for exact retries.",execute,true,true),
  anchor_hosted_timer_status:tool("Read the hosted logical timer and any due transition. Physical device state is separate.",schemas.anchor_hosted_timer_status,false),
  anchor_hosted_timer_command:tool("Apply a confirmed logical timer action against exact versions. The receipt does not confirm physical capture, Focus mode or integration effects.",timerCommand,true,true),
};
