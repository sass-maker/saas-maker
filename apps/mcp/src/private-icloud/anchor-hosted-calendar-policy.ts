import { z } from "zod";
import { CloudKitError } from "./cloudkit.js";
import { hostedEpoch as uuid, hostedTicket as hash } from "./hosted-proof.js";
import { hasDuplicateJsonKeys } from "./anchor-quarter-goal-policy.js";
import { anchorHostedRecordUUID as id } from "./anchor-hosted-records.js";

const identity={requestId:uuid,confirm:z.literal(true)};
const mapped={mappedBlockCount:z.number().int().min(0).max(20_000),mappedBlockDigest:hash,mappingFingerprint:hash};
const timing={title:z.string().max(10_000).refine(value=>value.trim().length>0),plannedStart:z.iso.datetime({offset:true}),plannedSeconds:z.number().int().safe().min(60)};
const operation=z.discriminatedUnion("action",[
  z.strictObject({action:z.literal("create"),id,expectedVersion:z.null(),...timing}),
  z.strictObject({action:z.literal("update"),id,expectedVersion:uuid,...timing}),
  z.strictObject({action:z.literal("remove"),id,expectedVersion:uuid}),
  z.strictObject({action:z.literal("detach"),id,expectedVersion:uuid}),
]);
const applySchema=z.strictObject({...identity,...mapped,publisherRevision:uuid,operations:z.array(operation).min(1).max(10)}).refine(value=>new Set(value.operations.map(op=>op.id)).size===value.operations.length);
const schemas={
  anchor_hosted_calendar_status:z.strictObject({}),
  anchor_hosted_calendar_claim:z.strictObject({...identity,...mapped,expectedPublisherRevision:uuid.nullable()}),
  anchor_hosted_calendar_apply:applySchema,
  anchor_hosted_calendar_resolve:applySchema,
  anchor_hosted_calendar_remove:z.strictObject({...identity,id,expectedVersion:uuid}),
  anchor_hosted_calendar_release:z.strictObject({...identity,publisherRevision:uuid,mappingFingerprint:hash}),
};
export const anchorHostedCalendarNames=["anchor_hosted_calendar_status","anchor_hosted_calendar_claim","anchor_hosted_calendar_apply","anchor_hosted_calendar_remove","anchor_hosted_calendar_release","anchor_hosted_calendar_resolve"] as const;
export function isAnchorHostedCalendarName(name:string):name is keyof typeof schemas { return Object.hasOwn(schemas,name); }
export function parseAnchorHostedCalendar(name:keyof typeof schemas,args:unknown) { return schemas[name].parse(args); }
const statusSchema=z.strictObject({isPublisher:z.boolean(),publisherRevision:uuid.nullable(),mappingFingerprint:hash.nullable(),
  calendarBlockCount:z.number().int().min(0).max(20_000),calendarBlockDigest:hash}).refine(value=>
    (value.publisherRevision===null)===(value.mappingFingerprint===null)&&(!value.isPublisher||value.publisherRevision!==null));
const fail=()=>{ throw new CloudKitError("unavailable","The native calendar receipt could not be verified."); };
export function checkCalendarStatus(name:string,args:unknown,data:unknown) {
  const result=statusSchema.safeParse(data);
  if(!result.success)return fail();
  if(name==="anchor_hosted_calendar_claim") {
    const input=schemas.anchor_hosted_calendar_claim.parse(args);
    if(!result.data.isPublisher||result.data.publisherRevision===input.expectedPublisherRevision||result.data.mappingFingerprint!==input.mappingFingerprint||result.data.calendarBlockCount!==input.mappedBlockCount||result.data.calendarBlockDigest!==input.mappedBlockDigest)return fail();
  }
  if(name==="anchor_hosted_calendar_release") {
    const input=schemas.anchor_hosted_calendar_release.parse(args);
    if(result.data.isPublisher||result.data.mappingFingerprint!==input.mappingFingerprint||result.data.publisherRevision===input.publisherRevision)return fail();
  }
  return result.data;
}
type Row={kind:string;id:string;version:string;payload:string|null};
/** Only exact approved PlanBlock and removal-marker receipts are accepted.
 * The shared record validator has already rejected all private keys. */
export function checkCalendarMutation(name:string,args:unknown,rows:Row[]) {
  const operations=name==="anchor_hosted_calendar_apply"||name==="anchor_hosted_calendar_resolve"?schemas.anchor_hosted_calendar_apply.parse(args).operations:
    [{...schemas.anchor_hosted_calendar_remove.parse(args),action:"remove" as const}];
  if(rows.some(row=>row.payload!==null&&hasDuplicateJsonKeys(row.payload)))return fail();
  const expected=operations.flatMap(op=>op.action==="remove"?[`planBlock/${op.id}`,`planRemoval/${op.id}`]:[`planBlock/${op.id}`]);
  if(rows.length!==expected.length||new Set(rows.map(row=>`${row.kind}/${row.id}`)).size!==expected.length||rows.some(row=>!expected.includes(`${row.kind}/${row.id}`)))return fail();
  for(const op of operations) {
    const block=rows.find(row=>row.kind==="planBlock"&&row.id===op.id)!;
    if(block.version===op.expectedVersion)return fail();
    if(op.action==="remove") {
      const marker=rows.find(row=>row.kind==="planRemoval"&&row.id===op.id);
      if(block.payload!==null||!marker?.payload||JSON.parse(marker.payload).blockID!==op.id)return fail();
      continue;
    }
    if(block.payload===null)return fail();
    const fields=JSON.parse(block.payload);
    if(op.action==="detach") {
      if(!["none","reminder"].includes(fields.integrationProtection))return fail();
    } else {
      if(!["calendar","both"].includes(fields.integrationProtection)||fields.title!==op.title||
        Date.parse(fields.plannedStart)!==Date.parse(op.plannedStart)||fields.plannedSeconds!==op.plannedSeconds||
        fields.stateRaw!=="planned"||fields.sessionID!==null||fields.actualStartedAt!==null||fields.actualEndedAt!==null||
        fields.templateID!==null||fields.templateOccurrenceDay!==null||fields.isTemplateOverride!==false||fields.isUnplannedTimeLog!==false)return fail();
      if(op.action==="create"&&(fields.integrationProtection!=="calendar"||fields.kindRaw!=="commitment"||fields.flexibilityRaw!=="fixed"||
        fields.projectID!==null||fields.privateDeletionProtected!==false))return fail();
    }
  }
}
