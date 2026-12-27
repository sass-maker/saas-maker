import { z } from "zod";
import { CloudKitError } from "./cloudkit.js";
import { hostedEpoch as uuid, hostedInteger as integer, hostedTicket as hash } from "./hosted-proof.js";

export const quarterKinds = ["quarterGoal", "quarterGoalAssignment", "quarterGoalPreference", "quarterActivityAttribution",
  "routineOccurrenceExclusion", "planRemoval"] as const;
export const quarter = z.literal("2027Q1");
const presetTitles = {pay:"Pay",learning:"Learning",fitness:"Fitness",relationships:"Relationships",personal:"Personal life"} as const;
export const pillarID = z.union([z.enum(["pay","learning","fitness","relationships","personal"]),uuid]);
const day = z.iso.date();
const timestamp = z.iso.datetime({offset:true});
const timeZone = z.string().min(1).max(100).refine(value=>{
  try { new Intl.DateTimeFormat("en",{timeZone:value}); return true; } catch { return false; }
});
const nonnegative = integer.min(0);
const seconds = z.number().finite().nonnegative();
const pagination={offset:nonnegative.max(10_000).optional(),limit:integer.min(1).max(20).optional()};
const itemKinds=z.enum(["threeThing","checklistItem"]);
const sourceKinds=z.enum(["actualEntry","focusSession","planBlock","threeThing","checklistItem"]);
const group=z.enum(["wealth","health","relationships","personalFulfillment"]);
const associationID=z.union([pillarID,group]);
const link=z.enum(["pillar","goal","unrelated","review"]);
const association={link,pillarID:associationID.nullable(),goalGeneration:uuid.nullable()};
function exactAssociation(value:{link:string|null;pillarID:string|null;goalGeneration:string|null}) {
  if(value.link==="pillar")return group.safeParse(value.pillarID).success&&value.goalGeneration===null;
  return value.link==="goal" ? pillarID.safeParse(value.pillarID).success&&value.goalGeneration!==null : value.pillarID===null&&value.goalGeneration===null;
}
const goalFields={pillarID,group:group.optional(),name:z.string().max(240).nullable(),outcome:z.string().max(10_000),commitment:z.string().max(10_000)};
function goalTitleKey(value:z.infer<z.ZodObject<typeof goalFields>>) {
  return (value.name??presetTitles[value.pillarID as keyof typeof presetTitles]??"").toLowerCase().trim().replace(/\s+/gu," ");
}
function validGoal(value:z.infer<z.ZodObject<typeof goalFields>>) {
  const normalized=goalTitleKey(value);
  return Boolean(normalized&&value.outcome.trim())&&!["needs review","no goal","automatic"].includes(normalized);
}
const definition=z.strictObject(goalFields).refine(validGoal);
const attributionFields={sourceKind:sourceKinds,sourceID:uuid,...association,derivedAt:timestamp};
const uniqueBlockIDs=z.array(uuid).max(500).refine(values=>new Set(values).size===values.length);

export const quarterRecordSchemas={
  quarterGoal:z.strictObject({quarter,...goalFields,generation:uuid}).refine(validGoal),
  quarterGoalAssignment:z.strictObject({itemKind:itemKinds,itemID:uuid,...association}).refine(exactAssociation),
  quarterGoalPreference:z.strictObject({enabled:z.boolean()}),
  quarterActivityAttribution:z.strictObject({...attributionFields,sourceVersion:uuid.nullable(),basisVersion:hash.nullable()})
    .refine(value=>exactAssociation(value)&&(value.sourceVersion===null)===(value.basisVersion===null)),
  routineOccurrenceExclusion:z.strictObject({templateID:uuid,day,removedBlockIDs:uniqueBlockIDs}),
  planRemoval:z.strictObject({blockID:uuid}),
};
type QuarterKind=typeof quarterKinds[number];
/** JSON.parse keeps the last duplicate property. Native migration signs raw
 * bytes, so reject duplicates without reserializing those bytes. Tokenize
 * all complete JSON strings to also catch escaped-equivalent property names. */
export function hasDuplicateJsonKeys(payload:string) {
  const tokens=payload.match(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/gu)??[];
  const objects:Set<string>[]=[];
  for(let index=0;index<tokens.length;index++) {
    const token=tokens[index]!;
    if(token==="{")objects.push(new Set());
    else if(token==="}")objects.pop();
    else if(token.startsWith('"')&&tokens[index+1]===":") {
      const name=JSON.parse(token) as string,keys=objects.at(-1);
      if(!keys||keys.has(name))return true;
      keys.add(name);
    }
  }
  return false;
}
export function quarterRecordIdentity(kind:QuarterKind,id:string,payload:unknown) {
  // Canonical keys are checked even for tombstones; they must not encode a
  // provider identifier or remembered title rule.
  const separator=id.split("/");
  switch(kind) {
    case "quarterGoal":return separator.length===2&&quarter.safeParse(separator[0]).success&&pillarID.safeParse(separator[1]).success&&
      (payload===null||id===`${(payload as {quarter:string}).quarter}/${(payload as {pillarID:string}).pillarID}`);
    case "quarterGoalAssignment":return uuid.safeParse(id).success&&(payload===null||id===(payload as {itemID:string}).itemID);
    case "quarterGoalPreference":return id==="automaticReview";
    case "quarterActivityAttribution":return separator.length===2&&sourceKinds.safeParse(separator[0]).success&&uuid.safeParse(separator[1]).success&&
      (payload===null||id===`${(payload as {sourceKind:string}).sourceKind}/${(payload as {sourceID:string}).sourceID}`);
    case "routineOccurrenceExclusion":return separator.length===2&&uuid.safeParse(separator[0]).success&&day.safeParse(separator[1]).success&&
      (payload===null||id===`${(payload as {templateID:string}).templateID}/${(payload as {day:string}).day}`);
    case "planRemoval":return uuid.safeParse(id).success&&(payload===null||id===(payload as {blockID:string}).blockID);
  }
}

const identity={requestId:uuid,confirm:z.literal(true)};
const quarterAction={...identity,quarter};
export const deleteScheduleOccurrence=z.strictObject({...identity,action:z.literal("delete_schedule_occurrence"),id:uuid,
  expectedVersion:uuid,day,timeZone,expectedExclusionVersion:uuid.nullable()});
export const quarterActions=[
  z.strictObject({...quarterAction,action:z.literal("save_quarter_goal"),...goalFields,expectedVersion:uuid.nullable()}).refine(validGoal),
  z.strictObject({...quarterAction,action:z.literal("delete_quarter_goal"),pillarID,expectedVersion:uuid}),
  z.strictObject({...quarterAction,action:z.literal("set_quarter_goal_assignment"),itemKind:itemKinds,itemID:uuid,expectedVersion:uuid.nullable(),
    expectedItemVersion:uuid,...association,link:z.enum(["pillar","goal","unrelated","review","automatic"])}).refine(exactAssociation),
  z.strictObject({...quarterAction,action:z.literal("set_quarter_goal_review"),expectedVersion:uuid.nullable(),enabled:z.boolean()}),
  z.strictObject({...quarterAction,action:z.literal("import_quarter_goals"),goals:z.array(definition).min(1).max(20)})
    .refine(value=>new Set(value.goals.map(goal=>goal.pillarID)).size===value.goals.length&&new Set(value.goals.map(goalTitleKey)).size===value.goals.length),
  deleteScheduleOccurrence,
] as const;
export const nativeActivityAttribution=z.strictObject({...quarterAction,action:z.literal("set_quarter_activity_attributions"),
  items:z.array(z.strictObject({...attributionFields,sourceVersion:uuid,basisVersion:hash,expectedVersion:uuid.nullable()})
    .refine(exactAssociation)).min(1).max(20)})
  .refine(value=>new Set(value.items.map(item=>`${item.sourceKind}/${item.sourceID}`)).size===value.items.length);

const monday=day.refine(value=>new Date(`${value}T00:00:00Z`).getUTCDay()===1);
const reviewRange={quarter,weekStart:monday,timeZone};
export const quarterReviewInput=z.strictObject({...reviewRange,...pagination});
export const quarterReviewItemsInput=quarterReviewInput.extend({onlyNeedsReview:z.boolean().optional()});
export const categoryDriftInput=z.strictObject({from:timestamp,to:timestamp,timeZone,...pagination}).refine(value=>{
  const duration=Date.parse(value.to)-Date.parse(value.from);
  return duration>0&&duration<=366*86_400_000;
});
const reviewHeader={...reviewRange,from:timestamp,to:timestamp,asOf:timestamp,sequence:nonnegative,basisVersion:hash};
const totals=z.strictObject({recordedSeconds:seconds,goalSeconds:seconds,unrelatedSeconds:seconds,reviewSeconds:seconds,missingSeconds:seconds,staleSeconds:seconds});
const quarterReviewResult=z.strictObject({...reviewHeader,totals,
  rows:z.union([
    z.array(z.strictObject({pillarID:group,recordedSeconds:seconds,linkedItemCount:nonnegative,completedItemCount:nonnegative})).max(4),
    z.array(z.strictObject({pillarID,goalGeneration:uuid,recordedSeconds:seconds,linkedItemCount:nonnegative,completedItemCount:nonnegative})).max(20),
  ]),
  nextOffset:nonnegative.nullable()});
const reviewAttribution=z.strictObject({status:z.enum(["explicit","derived","missing","stale"]),link:link.nullable(),
  pillarID:associationID.nullable(),goalGeneration:uuid.nullable(),derivedAt:timestamp.nullable()}).refine(value=>{
  if (!exactAssociation(value)) return false;
  if (value.status==="explicit") return value.link!==null&&value.derivedAt===null;
  if (value.status==="derived") return value.link!==null&&value.derivedAt!==null;
  return value.link===null&&(value.status==="stale"||value.derivedAt===null);
});
const sourceRoles={planBlock:["Schedule","Calendar","Recorded"],actualEntry:["Recorded"],focusSession:["Focus"],threeThing:["Three Things"],checklistItem:["Checklist"]};
const reviewItem=z.strictObject({sourceKind:sourceKinds,sourceRole:z.enum(["Schedule","Calendar","Recorded","Focus","Three Things","Checklist"]),
  sourceID:uuid,sourceVersion:uuid,title:z.string().max(12_000),occurredAt:timestamp,complete:z.boolean().nullable(),
  assignmentVersion:uuid.nullable(),attribution:reviewAttribution}).refine(value=>{
  if(!sourceRoles[value.sourceKind].includes(value.sourceRole))return false;
  const item=itemKinds.safeParse(value.sourceKind).success;
  return item ? value.complete!==null&&(value.attribution.status!=="explicit"||value.assignmentVersion!==null) :
    value.complete===null&&value.assignmentVersion===null&&value.attribution.status!=="explicit";
});
const quarterReviewItemsResult=z.strictObject({...reviewHeader,items:z.array(reviewItem).max(20),nextOffset:nonnegative.nullable()});
const categoryDriftResult=z.strictObject({from:timestamp,to:timestamp,timeZone,sequence:nonnegative,asOf:timestamp,
  rows:z.array(z.strictObject({category:z.enum(["Study","Career","Meeting","Fitness","Meal","Leisure","Rest","Work","Personal","Other"]),
    plannedSeconds:seconds,recordedSeconds:seconds,missingCount:nonnegative,addedSeconds:seconds,recoveredSeconds:seconds,
    medianStartShiftSeconds:z.number().finite().nullable(),deltaSeconds:z.number().finite().nullable()})).max(20),nextOffset:nonnegative.nullable()});

function badReceipt() {return new CloudKitError("unavailable","The hosted Anchor review result could not be confirmed.");}
function validatePage(count:number,next:number|null,query:z.infer<typeof quarterReviewInput>|z.infer<typeof categoryDriftInput>) {
  if (count>(query.limit??10)||next!==null&&(count===0||next!==(query.offset??0)+count)) throw badReceipt();
}
function near(left:number,right:number) {return Math.abs(left-right)<=Math.max(0.001,Math.max(Math.abs(left),Math.abs(right))*1e-9);}
function localDayStart(day:string,zone:string) {
  const formatter=new Intl.DateTimeFormat("en-US",{calendar:"gregory",numberingSystem:"latn",timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit"});
  const keyAt=(timestamp:number)=>{
    const parts=formatter.formatToParts(timestamp),get=(name:string)=>parts.find(part=>part.type===name)?.value??"";
    return `${get("year").padStart(4,"0")}-${get("month")}-${get("day")}`;
  };
  const utc=Date.parse(`${day}T00:00:00Z`);
  let low=utc-129_600_000,high=low;
  // Matches the product planner's first valid Gregorian local-day instant,
  // including offsets that change around midnight.
  while(high<=utc+129_600_000&&keyAt(high)!==day){low=high;high+=1_800_000;}
  if(high>utc+129_600_000)throw badReceipt();
  while(low<high) {const next=Math.floor((low+high)/2);if(keyAt(next)!==day)low=next+1;else high=next;}
  if(keyAt(low)!==day)throw badReceipt();
  return low;
}
function validateWeek(receipt:z.infer<typeof quarterReviewResult>|z.infer<typeof quarterReviewItemsResult>,query:z.infer<typeof quarterReviewInput>,elapsed:boolean) {
  const endDay=new Date(`${query.weekStart}T00:00:00Z`);endDay.setUTCDate(endDay.getUTCDate()+7);
  const from=localDayStart(query.weekStart,query.timeZone),end=localDayStart(endDay.toISOString().slice(0,10),query.timeZone);
  const to=elapsed?Math.max(from,Math.min(Date.parse(receipt.asOf),end)):end;
  if(receipt.quarter!==query.quarter||receipt.weekStart!==query.weekStart||receipt.timeZone!==query.timeZone||
    Date.parse(receipt.from)!==from||Date.parse(receipt.to)!==to)throw badReceipt();
}
export function checkQuarterReview(name:string,args:unknown,data:unknown) {
  if (name==="anchor_hosted_get_quarter_goal_review") {
    const query=quarterReviewInput.parse(args),result=quarterReviewResult.parse(data);
    validateWeek(result,query,true);validatePage(result.rows.length,result.nextOffset,query);
    const {recordedSeconds,goalSeconds,unrelatedSeconds,reviewSeconds,missingSeconds,staleSeconds}=result.totals;
    const rowSeconds=result.rows.reduce((total,row)=>total+row.recordedSeconds,0);
    if(!near(recordedSeconds,goalSeconds+unrelatedSeconds+reviewSeconds+missingSeconds+staleSeconds)||
      recordedSeconds>(Date.parse(result.to)-Date.parse(result.from))/1000+0.001||
      new Set(result.rows.map(row=>row.pillarID)).size!==result.rows.length||
      result.rows.some(row=>row.completedItemCount>row.linkedItemCount)||rowSeconds>goalSeconds+0.001||
      (query.offset??0)===0&&result.nextOffset===null&&!near(rowSeconds,goalSeconds)) throw badReceipt();
    return result;
  }
  if(name==="anchor_hosted_list_quarter_review_items") {
    const query=quarterReviewItemsInput.parse(args),result=quarterReviewItemsResult.parse(data);
    validateWeek(result,query,false);validatePage(result.items.length,result.nextOffset,query);
    if(new Set(result.items.map(item=>`${item.sourceKind}/${item.sourceID}/${item.sourceRole}/${Date.parse(item.occurredAt)}`)).size!==result.items.length||
      result.items.some(item=>Date.parse(item.occurredAt)<Date.parse(result.from)||Date.parse(item.occurredAt)>=Date.parse(result.to)||
        query.onlyNeedsReview&&item.attribution.link!=="review"&&!['missing','stale'].includes(item.attribution.status))) throw badReceipt();
    return result;
  }
  const query=categoryDriftInput.parse(args),result=categoryDriftResult.parse(data);
  if(result.from!==query.from||result.to!==query.to||result.timeZone!==query.timeZone) throw badReceipt();
  validatePage(result.rows.length,result.nextOffset,query);
  if(new Set(result.rows.map(row=>row.category)).size!==result.rows.length||result.rows.some(row=>
    row.deltaSeconds!==null&&(row.missingCount>0||!near(row.deltaSeconds,row.recordedSeconds-row.plannedSeconds)))) throw badReceipt();
  return result;
}

const quarterMutation=z.discriminatedUnion("action",[...quarterActions,nativeActivityAttribution]);
type ReceiptRecord={kind:string;id:string;payload:string|null};
function exactReceiptRow(records:readonly ReceiptRecord[],kind:string,id:string) {
  const matches=records.filter(row=>row.kind===kind&&row.id===id);
  if(matches.length!==1)throw badReceipt();
  return matches[0]!;
}
function receiptPayload<K extends QuarterKind>(row:ReceiptRecord,kind:K):z.infer<(typeof quarterRecordSchemas)[K]> {
  if(row.payload===null)throw badReceipt();
  return quarterRecordSchemas[kind].parse(JSON.parse(row.payload)) as z.infer<(typeof quarterRecordSchemas)[K]>;
}
function sameGoal(row:ReceiptRecord,input:z.infer<typeof definition>) {
  const goal=receiptPayload(row,"quarterGoal");
  return (input.group===undefined||goal.group===input.group)&&goal.pillarID===input.pillarID&&goal.name===input.name&&goal.outcome===input.outcome&&goal.commitment===input.commitment;
}
/** Applied receipts must describe the exact approved mutation. The product
 * independently verifies versions and atomically commits the write set. */
export function checkQuarterMutationReceipt(args:object,records:readonly ReceiptRecord[]) {
  const {preservePrivate:_,...withoutRetention}=args as Record<string,unknown>;
  if(withoutRetention.action==="delete_plan_block") {
    const id=uuid.parse(withoutRetention.id);
    if(records.length!==2||exactReceiptRow(records,"planBlock",id).payload!==null||
      receiptPayload(exactReceiptRow(records,"planRemoval",id),"planRemoval").blockID!==id)throw badReceipt();
    return;
  }
  if(withoutRetention.action==="set_three_thing_title") {
    const input=z.object({day,slot:z.number().int().min(0).max(2),requestId:uuid,title:z.string().trim().max(240),
      expectedVersion:uuid.nullable()}).parse(withoutRetention);
    if(records.length===0) {
      if(input.title&&input.expectedVersion===null)throw badReceipt();
      return; // An unchanged title or an already empty priority.
    }
    if(records.length>2)throw badReceipt();
    const priority=exactReceiptRow(records,"threeThing",`${input.day}/${input.slot}`);
    if(input.title) {
      if(priority.payload===null||hasDuplicateJsonKeys(priority.payload))throw badReceipt();
      const saved=z.strictObject({day,slot:z.number().int().min(0).max(2),thingID:uuid,title:z.string(),isDone:z.literal(false)}).parse(JSON.parse(priority.payload));
      if(saved.day!==input.day||saved.slot!==input.slot||saved.thingID!==input.requestId||saved.title!==input.title)throw badReceipt();
    } else if(priority.payload!==null)throw badReceipt();
    if(records.length===2) {
      const old=records.find(row=>row.kind==="quarterGoalAssignment");
      if(!old||old.payload!==null||!uuid.safeParse(old.id).success||input.expectedVersion===null||
        (input.title&&old.id===input.requestId))throw badReceipt();
    }
    return;
  }
  const parsed=quarterMutation.safeParse(withoutRetention);
  if(!parsed.success) {
    if(quarterMutation.options.some(schema=>schema.shape.action.safeParse(withoutRetention.action).success))throw badReceipt();
    return; // An existing, non-quarter hosted action.
  }
  const input=parsed.data;
  if(new Set(records.map(row=>`${row.kind}/${row.id}`)).size!==records.length)throw badReceipt();
  switch(input.action) {
    case "save_quarter_goal":
      if(records.length!==1||!sameGoal(exactReceiptRow(records,"quarterGoal",`${input.quarter}/${input.pillarID}`),input))throw badReceipt();
      return;
    case "import_quarter_goals":
      if(records.length!==input.goals.length||input.goals.some(goal=>!sameGoal(exactReceiptRow(records,"quarterGoal",`${input.quarter}/${goal.pillarID}`),goal)))throw badReceipt();
      return;
    case "delete_quarter_goal":
      if(records.length!==1||exactReceiptRow(records,"quarterGoal",`${input.quarter}/${input.pillarID}`).payload!==null)throw badReceipt();
      return;
    case "set_quarter_goal_assignment": {
      if(input.link==="automatic") {
        if(records.length===0) {if(input.expectedVersion!==null)throw badReceipt();return;}
        if(records.length!==1||exactReceiptRow(records,"quarterGoalAssignment",input.itemID).payload!==null)throw badReceipt();
        return;
      }
      if(records.length!==1)throw badReceipt();
      const row=receiptPayload(exactReceiptRow(records,"quarterGoalAssignment",input.itemID),"quarterGoalAssignment");
      if(row.itemKind!==input.itemKind||row.itemID!==input.itemID||row.link!==input.link||row.pillarID!==input.pillarID||row.goalGeneration!==input.goalGeneration)throw badReceipt();
      return;
    }
    case "set_quarter_goal_review":
      if(records.length!==1||receiptPayload(exactReceiptRow(records,"quarterGoalPreference","automaticReview"),"quarterGoalPreference").enabled!==input.enabled)throw badReceipt();
      return;
    case "set_quarter_activity_attributions":
      if(records.length!==input.items.length)throw badReceipt();
      for(const item of input.items) {
        const row=receiptPayload(exactReceiptRow(records,"quarterActivityAttribution",`${item.sourceKind}/${item.sourceID}`),"quarterActivityAttribution");
        if(row.sourceKind!==item.sourceKind||row.sourceID!==item.sourceID||row.sourceVersion!==item.sourceVersion||row.basisVersion!==item.basisVersion||
          row.link!==item.link||row.pillarID!==item.pillarID||row.goalGeneration!==item.goalGeneration||Date.parse(row.derivedAt)!==Date.parse(item.derivedAt))throw badReceipt();
      }
      return;
    case "delete_schedule_occurrence": {
      if((records.length!==2&&records.length!==3)||exactReceiptRow(records,"planBlock",input.id).payload!==null)throw badReceipt();
      // The product may atomically materialize the deleted block's recorded
      // history. The enclosing semantic schema checks the full safe payload;
      // here require the exact live historical row and its original plan link.
      if(records.length===3) {
        const actual=exactReceiptRow(records,"actualEntry",input.id);
        if(actual.payload===null||z.object({sourcePlanID:uuid}).parse(JSON.parse(actual.payload)).sourcePlanID!==input.id)throw badReceipt();
      }
      const marker=records.find(row=>row.kind==="planRemoval"||row.kind==="routineOccurrenceExclusion");
      if(!marker)throw badReceipt();
      if(marker.kind==="planRemoval") {
        if(marker.id!==input.id||receiptPayload(marker,"planRemoval").blockID!==input.id)throw badReceipt();
      } else if(marker.kind==="routineOccurrenceExclusion") {
        const exclusion=receiptPayload(marker,"routineOccurrenceExclusion");
        if(exclusion.day!==input.day||marker.id!==`${exclusion.templateID}/${exclusion.day}`||!exclusion.removedBlockIDs.includes(input.id))throw badReceipt();
      } else throw badReceipt();
      return;
    }
  }
}
