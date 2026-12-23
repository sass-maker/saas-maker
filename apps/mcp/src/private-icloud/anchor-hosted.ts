import { z } from "zod";
import { anchorHostedCalendarNames, isAnchorHostedCalendarName, checkCalendarStatus, checkCalendarMutation } from "./anchor-hosted-calendar-policy.js";
import { CloudKitError, verifyNativeAppleIdentity, type CloudKitProduct } from "./cloudkit.js";
import { importDeviceKey, verifySignature } from "./device.js";
import { digest, randomTicket } from "./session.js";
import { HostedChallenges, hostedDomain, hostedEnrollmentLifetime, hostedEnrollmentStart, hostedEnrollmentFinish,
  hostedSignedInput, hostedTicket, hostedEpoch, hostedInteger, hostedRevision, hostedAuthoritySchema, hostedJson, hostedIso,
  type HostedAuthority, type HostedPrincipal, type HostedProofBindings, type HostedFence, hostedFenceFields as fenceFields } from "./hosted-proof.js";
import { isSafeHostedAnchorRecord, projectMcpRecord, anchorHostedRecordUUID } from "./anchor-hosted-records.js";
import { checkQuarterReview,checkQuarterMutationReceipt,quarterKinds,hasDuplicateJsonKeys } from "./anchor-quarter-goal-policy.js";
import { anchorHostedKind, anchorHostedJournalTools, anchorHostedPlannerDayInput, anchorHostedAnalyticsSpec, anchorHostedNativeGoalListInput, parseAnchorHostedTool } from "./anchor-hosted-policy.js";

const purpose = z.enum(["status", "stage", "activate", "commit", "changes", "abort", "revoke", "erase", "authorize-mcp", "semantic"]);
type Purpose = z.infer<typeof purpose>;
const challengeInput = z.strictObject({ deviceId: hostedTicket, purpose });
const anchorEnrollmentStart = hostedEnrollmentStart.extend({activeReplicaOnly:z.literal(true).optional()});
const epoch = hostedEpoch;
const revision = hostedRevision;
const sequence = hostedInteger.min(0);
const kind = anchorHostedKind;
const key = { kind, id: z.string().min(1).max(128) };
const payload = z.string().max(100_000).nullable();
const recordFields = { ...key, payload, version: epoch, modifiedAt: hostedInteger };
const record = z.strictObject(recordFields).refine(isSafeHostedAnchorRecord);
const recordsResult = z.strictObject({ records: z.array(record).max(20), sequence });
const changesResult = z.strictObject({ changes: z.array(z.strictObject({ sequence: revision, record })).max(20), nextCursor: sequence, hasMore: z.boolean() });
// Swift Codable omits nil optional fields. Normalize those omissions only
// when parsing authenticated native requests, after the raw bytes are signed.
const stageArgs = z.strictObject({ epoch, requestId: epoch, records: z.array(z.strictObject({ ...key, payload:payload.default(null), sourceModifiedAt: hostedInteger }).refine(row=>{
  if(row.kind!=="actualEntry"&&row.kind!=="threeThing"&&!quarterKinds.some(kind=>kind===row.kind))return true;
  if(!isSafeHostedAnchorRecord(row))return false;
  if(row.kind!=="quarterActivityAttribution"||row.payload===null)return true;
  const attribution=JSON.parse(row.payload) as {sourceVersion:unknown;basisVersion:unknown};
  return attribution.sourceVersion===null&&attribution.basisVersion===null;
})).min(1).max(20) });
const activateArgs = z.strictObject({ epoch, count: hostedInteger.min(1).max(20_000), digest: hostedTicket });
const commitArgs = z.strictObject({ epoch, requestId: epoch, mutations: z.array(z.strictObject({ ...key, payload:payload.default(null), expectedVersion: epoch.nullable().default(null) })
  .refine(row=>!quarterKinds.some(kind=>kind===row.kind)&&((row.kind!=="actualEntry"&&row.kind!=="threeThing")||isSafeHostedAnchorRecord(row)))).min(1).max(20) });
const changesArgs = z.strictObject({ epoch, cursor: sequence, limit: hostedInteger.min(1).max(20) });
const eraseArgs = z.strictObject({ epoch, sequence, count: hostedInteger.min(0).max(20_000), digest: hostedTicket, confirm: z.literal(true) });
const authorizeArgs = z.strictObject({ epoch, consentRevision: revision, confirm: z.literal(true) });
const semanticArgs = z.strictObject({ epoch, name: z.enum(["anchor_hosted_execute", "anchor_hosted_timer_command", "anchor_hosted_timer_status", "anchor_hosted_list_records", "anchor_hosted_get_planner_day",
    "anchor_hosted_get_quarter_goal_review","anchor_hosted_list_quarter_review_items","anchor_hosted_get_category_drift",...anchorHostedCalendarNames]),
  arguments: z.record(z.string(),z.unknown()) });
const semanticResult = z.strictObject({ state: z.literal("applied"), sequence, records: z.array(record).max(20),
  logicalTimer: z.literal(true).optional(), deviceEffectsConfirmed: z.literal(false).optional(), hasMore:z.boolean().optional() });
const live = <T extends z.infer<typeof kind>>(kindName:T) => z.strictObject({...recordFields,kind:z.literal(kindName),payload:z.string().max(100_000)}).refine(isSafeHostedAnchorRecord);
const liveRecord=z.strictObject({...recordFields,payload:z.string().max(100_000)}).refine(isSafeHostedAnchorRecord);
const getResult=z.strictObject({record:liveRecord.nullable(),tombstoneVersion:epoch.nullable(),sequence});
const listResult=z.strictObject({records:z.array(liveRecord).max(20),nextAfterID:z.string().max(128).nullable(),sequence});
const timerStatusResult=z.strictObject({logicalTimer:z.literal(true),deviceEffectsConfirmed:z.literal(false),
  timer:live("timerState"),session:live("focusSession").nullable(),elapsedSeconds:z.number().finite().nonnegative(),deadline:hostedInteger.nullable()});
const plannerDayBase={day:z.iso.date(),timeZone:z.string().min(1).max(100),version:hostedTicket,sequence};
const plannerDayResult=z.discriminatedUnion("kind",[
  z.strictObject({...plannerDayBase,kind:z.literal("habit"),habit:live("scheduleTemplate"),completion:live("habitCompletion").nullable(),placedBlock:live("planBlock").nullable()}),
  z.strictObject({...plannerDayBase,kind:z.literal("confirmation"),confirmation:live("dayPlanConfirmation").nullable(),baselineHash:hostedTicket}),
]);
const epochArgs = z.strictObject({ epoch });
const replicaOperation = z.enum(["migration", "add", "replace"]);
type ReplicaOperation = z.infer<typeof replicaOperation>;
type ReplicaChange = { operation: "add" | "replace" | "revoke"; epoch: string; requestId: string; deviceId: string;
  expectedNativeRevision: number; replacedDeviceId?: string };
const changeReceipt = z.strictObject({ operation: z.enum(["add","replace","revoke"]), deviceId: hostedTicket,
  replacedDeviceId: hostedTicket.nullable(), nativeRevision: revision });
type Grant = { deviceId: string; nativeRevision: number; epoch: string };
type NativeGrant<T> = T & { grant: Grant };
export interface AnchorHostedJournalService {
  prepare(principal: HostedPrincipal, input: { migrationId: string; deviceId: string }): Promise<unknown>;
  authority(principal: HostedPrincipal, input: { deviceId?: string }): Promise<unknown>;
  changeReplica(principal: HostedPrincipal, input: ReplicaChange): Promise<unknown>;
  stage(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof stageArgs>>): Promise<unknown>;
  activate(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof activateArgs>>): Promise<unknown>;
  nativeCommit(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof commitArgs>>): Promise<unknown>;
  changes(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof changesArgs>>): Promise<unknown>;
  nativeSemantic(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof semanticArgs>>): Promise<unknown>;
  abort(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof epochArgs> & { confirm: true }>): Promise<unknown>;
  erase(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof eraseArgs>>): Promise<unknown>;
  authorizeMcp(principal: HostedPrincipal, input: NativeGrant<{ epoch: string; expectedConsentRevision: number; confirm: true }>): Promise<unknown>;
  revokeReplicaMcp(principal: HostedPrincipal, input: { authorization:string; epoch:string; requestId:string; deviceId:string; expectedNativeRevision:number }): Promise<unknown>;
  revokeMcp(principal: HostedPrincipal, input: { authorization: string; epoch: string; expectedConsentRevision: number }): Promise<unknown>;
  tool(principal: HostedPrincipal, input: { authorization: string; epoch: string; consentRevision: number; name: string; arguments: object }): Promise<unknown>;
}
/** Trusted private legacy Hub endpoint independently resolves the old
 * account from the original scoped bearer. It returns only an opaque intent. */
export interface AnchorLegacyFenceService {
  reserve(input:{authorization:string;intentId:string;subjectFingerprint:string}):Promise<unknown>;
  commit(input:{intentId:string;subjectFingerprint:string}):Promise<unknown>;
  abort(input:{intentId:string;subjectFingerprint:string}):Promise<unknown>;
  discard(input:{intentId:string;subjectFingerprint:string}):Promise<unknown>;
}
export interface AnchorHostedBindings extends HostedProofBindings {
  ANCHOR_LEGACY_FENCE?: AnchorLegacyFenceService;
  ANCHOR_HOSTED_JOURNAL?: AnchorHostedJournalService;
  ANCHOR_HOSTED_JOURNAL_ENABLED?: string;
}
type Ticket = { subject: string; apple_owner: string; operation: ReplicaOperation; epoch: string | null; replaced_device_id: string | null; legacy_intent_id:string|null;
  expires_at: number; device_id: string | null; public_key: string | null; challenge: string | null };
type Replica = { device_id: string; public_key: string; operation: ReplicaOperation; replica_state: "pending" | "registered" | "revoked";
  replica_epoch: string | null; expected_native_revision: number | null; replaced_device_id: string | null; erase_digest:string|null; erase_revision:number|null };
type Device = { fence: HostedFence; replica: Replica };
const encoder = new TextEncoder();

const errors: Record<string,string> = {
  invalid_input: "Check the exact hosted Anchor request.", invalid_record: "Check the hosted Anchor record schema.",
  invalid_device: "This hosted Anchor device is not authorized.", invalid_enrollment: "Start a fresh hosted Anchor enrollment.",
  account_mismatch: "Use the already paired Apple Account.", reconnect_required: "Pair your Apple Account before migration.",
  consent_changed: "The hosted Anchor consent or replica membership changed.", conflict: "Read the current hosted Anchor state before retrying.",
  insufficient_scope: "Explicit delegated Anchor write consent is required.", protected_record: "This record requires native handling.",
  reference_missing: "The selected record is missing.", not_found: "The hosted Anchor record was not found.",
  device_limit: "Revoke an unused replica before adding another.", too_many_records: "The hosted Anchor record limit was reached.",
  busy: "Resolve the existing operation before continuing.", unavailable: "The hosted Anchor service is temporarily unavailable.",
  execution_unconfirmed: "Retry the exact original request identity to confirm its outcome.",
  indeterminate: "The hosted result is uncertain. Resolve it using the original request identity.",
  unsupported: "This operation is unavailable for hosted Anchor.",
};
function failure(code: string) {
  const safe = Object.hasOwn(errors, code) ? code : "unavailable";
  return new CloudKitError(safe, errors[safe]!);
}
function unwrap(value: unknown): unknown {
  const response = z.discriminatedUnion("ok", [
    z.strictObject({ ok: z.literal(true), data: z.unknown() }),
    z.strictObject({ ok: z.literal(false), error: z.object({ code: z.string() }).passthrough() }),
  ]).safeParse(value);
  if (!response.success) throw failure("unavailable");
  if (!response.data.ok) throw failure(response.data.error.code);
  return response.data.data;
}
function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const response = schema.safeParse(unwrap(value));
  if (!response.success) throw failure("unavailable");
  return response.data;
}
function isLive(state: HostedAuthority) { return state.state === "staging" || state.state === "active"; }
function checkedSemantic(name:string,value:unknown,args:object) {
  if(name==="anchor_hosted_calendar_apply"||name==="anchor_hosted_calendar_resolve") {
    const data=unwrap(value);
    const cancelled=z.strictObject({state:z.literal("cancelled"),records:z.tuple([]),sequence}).safeParse(data);
    if(cancelled.success)return cancelled.data;
  }
  const result=checked(semanticResult,value);
  if(name==="anchor_hosted_timer_command"&&(result.logicalTimer!==true||result.deviceEffectsConfirmed!==false)) throw failure("unavailable");
  const materialize=name==="anchor_hosted_execute"&&z.object({action:z.string()}).parse(args).action==="materialize_day";
  if(materialize?typeof result.hasMore!=="boolean":result.hasMore!==undefined)throw failure("unavailable");
  if(name==="anchor_hosted_execute")checkQuarterMutationReceipt(args,result.records);
  if(isAnchorHostedCalendarName(name)) {
    if(result.logicalTimer!==undefined||result.deviceEffectsConfirmed!==undefined)throw failure("unavailable");
    checkCalendarMutation(name,args,result.records);
  }
  return result;
}
function checkedMcpData(name:string,value:unknown,args:object) {
  switch(name) {
    case "anchor_hosted_get_record": {
      const result=checked(getResult,value),query=z.object({kind,id:z.string()}).parse(args);
      if(result.record&&(result.record.kind!==query.kind||result.record.id!==query.id||result.tombstoneVersion!==null)) throw failure("unavailable");
      return {...result,record:result.record&&projectMcpRecord(result.record)};
    }
    case "anchor_hosted_list_records": {
      const result=checked(listResult,value),query=z.object({kind}).parse(args);
      if(result.records.some(row=>row.kind!==query.kind)) throw failure("unavailable");
      return {...result,records:result.records.map(projectMcpRecord)};
    }
    case "anchor_hosted_get_planner_day":{
      const result=checkedPlannerDay(value,args);
      return result.kind==="habit"?{...result,habit:projectMcpRecord(result.habit),completion:result.completion&&projectMcpRecord(result.completion),placedBlock:result.placedBlock&&projectMcpRecord(result.placedBlock)}:
        {...result,confirmation:result.confirmation&&projectMcpRecord(result.confirmation)};
    }
    case "anchor_hosted_get_analytics": {
      const data=checked(z.record(z.string(),z.json()),value);
      anchorHostedAnalyticsSpec.validateResult(args,data,"read",null);
      return data;
    }
    case "anchor_hosted_get_quarter_goal_review":
    case "anchor_hosted_list_quarter_review_items":
    case "anchor_hosted_get_category_drift":return checkQuarterReview(name,args,unwrap(value));
    case "anchor_hosted_timer_status":{
      const result=checked(timerStatusResult,value);
      return {...result,timer:projectMcpRecord(result.timer),session:result.session&&projectMcpRecord(result.session)};
    }
    case "anchor_hosted_execute":
    case "anchor_hosted_timer_command":{
      const result=checkedSemantic(name,value,args);
      return {...result,records:result.records.map(projectMcpRecord)};
    }
    default:throw failure("unsupported");
  }
}
function checkedNativeGoalPage(value:unknown,args:unknown) {
  const result=checked(listResult,value),query=anchorHostedNativeGoalListInput.parse(args);
  const after=query.afterID??"",ids=result.records.map(row=>row.id);
  // Product pages may end on a tombstone, so the next cursor can exceed the
  // last live row. The cursor and every returned ID must still advance.
  if(result.records.length>(query.limit??20)||result.records.some((row,index)=>row.kind!=="goal"||
    !anchorHostedRecordUUID.safeParse(row.id).success||row.id<=(ids[index-1]??after))||
    result.nextAfterID!==null&&(!anchorHostedRecordUUID.safeParse(result.nextAfterID).success||
      result.nextAfterID<=after||result.nextAfterID<(ids.at(-1)??after)))throw failure("unavailable");
  return {...result,records:result.records.map(projectMcpRecord)};
}
function checkedNativeTimerStatus(value:unknown) {
  const result=checked(timerStatusResult,value);
  const pointer=z.object({activeSessionID:anchorHostedRecordUUID.nullable(),planBlockID:anchorHostedRecordUUID.nullable(),capturePending:z.boolean()}).parse(JSON.parse(result.timer.payload));
  if(result.timer.id!=="active"||pointer.activeSessionID!==(result.session?.id??null))throw failure("unavailable");
  if(result.session) {
    const lifecycle=z.object({stateRaw:z.enum(["running","paused"]),runningSince:z.iso.datetime({offset:true}).nullable(),endedAt:z.null(),
      plannedSeconds:z.number().int().nonnegative(),bankedSeconds:z.number().nonnegative()}).safeParse(JSON.parse(result.session.payload));
    if(!lifecycle.success)throw failure("unavailable");
    const session=lifecycle.data,running=session.stateRaw==="running";
    if(running!==(session.runningSince!==null)||result.elapsedSeconds<session.bankedSeconds||
      (!running&&result.elapsedSeconds!==session.bankedSeconds))throw failure("unavailable");
    const deadline=running&&session.runningSince!==null&&session.plannedSeconds>0
      ?Date.parse(session.runningSince)+Math.round(Math.max(0,session.plannedSeconds-session.bankedSeconds)*1000):null;
    if(result.deadline!==deadline)throw failure("unavailable");
  } else if(result.elapsedSeconds!==0||result.deadline!==null||pointer.planBlockID!==null||pointer.capturePending)throw failure("unavailable");
  return {...result,timer:projectMcpRecord(result.timer),session:result.session&&projectMcpRecord(result.session)};
}
function checkedPlannerDay(value:unknown,args:unknown) {
  const result=checked(plannerDayResult,value), query=anchorHostedPlannerDayInput.parse(args);
  if(result.day!==query.day||result.timeZone!==query.timeZone||
      (query.habitID ? result.kind!=="habit"||result.habit.id!==query.habitID : result.kind!=="confirmation")) throw failure("unavailable");
  return result;
}


/** One Anchor authority, many separately signed native replicas. The local
 * directory holds verified public keys, while the private product service
 * owns membership, revision and every journal mutation. */
export class AnchorHostedJournal {
  constructor(private readonly product: CloudKitProduct, private readonly env: AnchorHostedBindings) {}
  private service() {
    if (!this.env.ANCHOR_HOSTED_JOURNAL) throw failure("unavailable");
    return this.env.ANCHOR_HOSTED_JOURNAL;
  }
  private canOperate(subject: string) {
    return this.env.ANCHOR_HOSTED_JOURNAL_ENABLED === "qualification" &&
      subject === this.env.ICLOUD_QUALIFICATION_SUBJECT && Boolean(this.env.ANCHOR_HOSTED_JOURNAL && this.env.ANCHOR_LEGACY_FENCE);
  }
  canStart(subject: string) {
    return this.canOperate(subject) && Boolean(this.env.ICLOUD_NATIVE_API_TOKEN && this.env.ICLOUD_NATIVE_API_TOKEN !== this.env.CLOUDKIT_API_TOKEN);
  }
  private async principal(fence: HostedFence): Promise<HostedPrincipal> {
    return { issuer: this.env.AUTH0_ISSUER, subject: fence.subject, appleOwnerFingerprint: await digest(fence.apple_owner) };
  }
  async forSubject(subject: string) {
    return this.env.ICLOUD_DB.prepare(`SELECT ${fenceFields} FROM icloud_hosted_authorities WHERE product=? AND subject=? AND state!='aborted'`)
      .bind(this.product.id, subject).first<HostedFence>();
  }
  private async forDevice(deviceId: string): Promise<Device> {
    const replica = await this.env.ICLOUD_DB.prepare(`SELECT subject,apple_owner,device_id,public_key,operation,state AS replica_state,
      epoch AS replica_epoch,expected_native_revision,replaced_device_id,erase_digest,erase_revision FROM icloud_hosted_replica_keys WHERE product=? AND device_id=?`)
      .bind(this.product.id, deviceId).first<Replica & {subject:string;apple_owner:string}>();
    if (replica) {
      const fence = await this.env.ICLOUD_DB.prepare(`SELECT ${fenceFields} FROM icloud_hosted_authorities WHERE product=? AND subject=? AND apple_owner=?`)
        .bind(this.product.id, replica.subject, replica.apple_owner).first<HostedFence>();
      if (!fence || (replica.replica_epoch === null ? replica.replica_state !== "pending" || replica.device_id !== fence.device_id : replica.replica_epoch !== fence.epoch)) throw failure("invalid_device");
      return { fence, replica };
    }
    if (await this.env.ICLOUD_DB.prepare("SELECT 1 FROM icloud_hosted_replica_tickets WHERE product=? AND device_id=? AND expires_at>?")
      .bind(this.product.id, deviceId, Date.now()).first()) throw failure("busy");
    throw failure("invalid_device");
  }
  async cleanup() {
    await this.env.ICLOUD_DB.batch([
      this.env.ICLOUD_DB.prepare("DELETE FROM icloud_hosted_replica_tickets WHERE product=? AND expires_at<=?").bind(this.product.id, Date.now()),
      this.env.ICLOUD_DB.prepare("DELETE FROM icloud_hosted_replays WHERE product=? AND expires_at<=?").bind(this.product.id, Date.now()),
    ]);
    if(!this.env.ANCHOR_LEGACY_FENCE)return;
    const discarded=await this.env.ICLOUD_DB.prepare(`SELECT intent_id,subject FROM icloud_hosted_replica_discarded
      WHERE product=? ORDER BY queued_at LIMIT 20`).bind(this.product.id).all<{intent_id:string;subject:string}>();
    for(const row of discarded.results) {
      // A reserved-only discard cannot release a committed legacy fence. Keep
      // the local outbox entry until the exact remote discard is acknowledged.
      try {
        checked(z.strictObject({discarded:z.literal(true)}),await this.env.ANCHOR_LEGACY_FENCE.discard({intentId:row.intent_id,subjectFingerprint:await digest(row.subject)}));
        await this.env.ICLOUD_DB.prepare(`DELETE FROM icloud_hosted_replica_discarded WHERE product=? AND intent_id=? AND subject=?`)
          .bind(this.product.id,row.intent_id,row.subject).run();
      } catch { /* The next scheduled sweep retries the same exact intent. */ }
    }
  }

  async begin(subject: string, operation: ReplicaOperation = "migration", replacedDeviceId?: string, authorization?:string) {
    if (!this.canStart(subject)) throw failure("unavailable");
    const fence = await this.forSubject(subject);
    if (operation === "migration" ? Boolean(fence) : !fence) throw failure("consent_changed");
    if (fence) {
      const state = await this.status(fence);
      if (!isLive(state) || !fence.epoch) throw failure("consent_changed");
      // Only one source may stage the original migration snapshot. An add
      // during staging is recovery for an owner with no live replica grant.
      if (operation === "add" && state.state === "staging" && state.nativeAllowed) throw failure("busy");
      if (operation === "replace") {
        if (!replacedDeviceId) throw failure("invalid_input");
        const existing = await this.forDevice(replacedDeviceId);
        if (existing.fence.subject !== subject || existing.fence.epoch !== state.epoch ||
          !(await this.deviceStatus(existing)).nativeAllowed) throw failure("invalid_device");
      }
    }
    if ((operation === "replace") !== Boolean(replacedDeviceId)) throw failure("invalid_input");
    const ticket = randomTicket(), hash = await digest(ticket), now = Date.now(), expiresAt = now + hostedEnrollmentLifetime;
    const legacyIntent = operation === "migration" ? hash : null;
    if (legacyIntent && !authorization) throw failure("insufficient_scope");
    const saved = await this.env.ICLOUD_DB.prepare(`INSERT INTO icloud_hosted_replica_tickets(product,subject,apple_owner,operation,legacy_intent_id,epoch,replaced_device_id,ticket_hash,expires_at)
      SELECT product,subject,apple_owner,?,?,${operation === "migration" ? "NULL" : "epoch"},?,?,?
      FROM ${operation === "migration" ? "icloud_sessions" : "icloud_hosted_authorities"} WHERE product=? AND subject=?
      ${operation === "migration" ? "" : "AND state IN ('preparing','hosted') AND epoch=?"}
      ON CONFLICT(product,subject) DO UPDATE SET apple_owner=excluded.apple_owner,operation=excluded.operation,legacy_intent_id=excluded.legacy_intent_id,epoch=excluded.epoch,
        replaced_device_id=excluded.replaced_device_id,ticket_hash=excluded.ticket_hash,expires_at=excluded.expires_at,
        device_id=NULL,public_key=NULL,challenge=NULL,claim_id=NULL
      WHERE icloud_hosted_replica_tickets.claim_id IS NULL OR icloud_hosted_replica_tickets.expires_at<=?`)
      .bind(operation, legacyIntent, replacedDeviceId ?? null, hash, expiresAt, this.product.id, subject,
        ...(operation === "migration" ? [] : [fence!.epoch]), now).run();
    // An updated ticket can enqueue a discarded reservation in the same
    // transaction. D1's count includes this trigger effect.
    if (!saved.meta.changes) {
      if (operation === "migration" && !await this.env.ICLOUD_DB.prepare("SELECT 1 FROM icloud_sessions WHERE product=? AND subject=?")
        .bind(this.product.id, subject).first()) throw failure("reconnect_required");
      throw failure("busy");
    }
    if(legacyIntent) {
      const reservation=checked(z.strictObject({intentId:hostedTicket}),await this.env.ANCHOR_LEGACY_FENCE!.reserve({
        authorization:authorization!,intentId:legacyIntent,subjectFingerprint:await digest(subject),
      }));
      if(reservation.intentId!==legacyIntent)throw failure("unavailable");
    }
    return { ticket, expiresAt: hostedIso(expiresAt) };
  }
  private async ticket(hash: string) {
    const row = await this.env.ICLOUD_DB.prepare(`SELECT t.subject,t.apple_owner,t.operation,t.epoch,t.replaced_device_id,t.legacy_intent_id,t.expires_at,t.device_id,t.public_key,t.challenge
      FROM icloud_hosted_replica_tickets t WHERE t.product=? AND t.ticket_hash=? AND t.expires_at>? AND t.claim_id IS NULL
      AND ((t.operation='migration' AND EXISTS (SELECT 1 FROM icloud_sessions s WHERE s.product=t.product AND s.subject=t.subject AND s.apple_owner=t.apple_owner))
        OR (t.operation!='migration' AND EXISTS (SELECT 1 FROM icloud_hosted_authorities h WHERE h.product=t.product AND h.subject=t.subject
          AND h.apple_owner=t.apple_owner AND h.epoch=t.epoch AND h.state IN ('preparing','hosted'))))`)
      .bind(this.product.id, hash, Date.now()).first<Ticket>();
    if (!row || !this.canStart(row.subject)) throw failure("invalid_enrollment");
    return row;
  }
  async start(input: z.infer<typeof anchorEnrollmentStart>) {
    await importDeviceKey(input.publicKey);
    const hash = await digest(input.ticket), before = await this.ticket(hash);
    if(input.activeReplicaOnly) {
      // A Watch must never claim the initial migration or a staging recovery
      // ticket. Verify the current product authority before reserving a key.
      if(before.operation==="migration"||!before.epoch)throw failure("invalid_enrollment");
      const fence=await this.forSubject(before.subject);
      if(!fence||fence.epoch!==before.epoch||fence.apple_owner!==before.apple_owner)throw failure("consent_changed");
      const state=checked(hostedAuthoritySchema,await this.service().authority(await this.principal(fence),{}));
      if(state.state!=="active"||state.epoch!==before.epoch)throw failure("consent_changed");
    }
    if (!before.public_key) await this.env.ICLOUD_DB.prepare(`UPDATE icloud_hosted_replica_tickets SET device_id=?,public_key=?,challenge=?
      WHERE product=? AND ticket_hash=? AND expires_at>? AND claim_id IS NULL AND public_key IS NULL`)
      .bind(randomTicket(), input.publicKey, randomTicket(), this.product.id, hash, Date.now()).run();
    const row = await this.ticket(hash);
    if (!row.device_id || !row.challenge || row.public_key !== input.publicKey) throw failure("invalid_enrollment");
    return { deviceId: row.device_id, challenge: row.challenge, apiToken: this.env.ICLOUD_NATIVE_API_TOKEN!,
      appleOwnerFingerprint: await digest(row.apple_owner),
      expiresAt: hostedIso(row.expires_at), serverNow: hostedIso(Date.now()) };
  }
  async finish(input: z.infer<typeof hostedEnrollmentFinish>) {
    const hash = await digest(input.ticket), row = await this.ticket(hash);
    if (!row.public_key || row.device_id !== input.deviceId || row.challenge !== input.challenge) throw failure("invalid_enrollment");
    await verifySignature(this.product, row.public_key, "enroll", input.deviceId, input.challenge, input.webToken, input.signature, hostedDomain);
    const claim = randomTicket(), db = this.env.ICLOUD_DB;
    const match = [this.product.id, hash, input.deviceId, input.challenge] as const;
    const claimed = await db.prepare(`UPDATE icloud_hosted_replica_tickets SET claim_id=? WHERE product=? AND ticket_hash=? AND device_id=? AND challenge=?
      AND claim_id IS NULL AND expires_at>?`).bind(claim,...match,Date.now()).run();
    if (claimed.meta.changes !== 1) throw failure("invalid_enrollment");
    try {
      const verifiedOwner = await verifyNativeAppleIdentity(this.product, this.env.ICLOUD_NATIVE_API_TOKEN!, input.webToken, "current");
      if (verifiedOwner !== row.apple_owner) throw failure("account_mismatch");
      if (!this.canStart(row.subject)) throw failure("unavailable");
      if (row.operation === "migration") await this.freeze(row, input.deviceId, hash, claim);
      else await this.recordReplica(row, input.deviceId, hash, claim);
      return { deviceId: input.deviceId, authority: await this.deviceStatus(await this.forDevice(input.deviceId)) };
    } finally {
      await db.prepare("DELETE FROM icloud_hosted_replica_tickets WHERE product=? AND ticket_hash=? AND claim_id=?")
        .bind(this.product.id, hash, claim).run();
    }
  }
  private async freeze(row: Ticket, deviceId: string, hash: string, claim: string) {
    const db = this.env.ICLOUD_DB, now = Date.now();
    // Both the durable owner fence and first verified key must commit before
    // the old session (and its queued execution authority) is removed.
    const [admitted,keyAdded,removed] = await db.batch([
      db.prepare(`INSERT INTO icloud_hosted_authorities(product,subject,apple_owner,state,device_id,public_key,created_at)
        SELECT s.product,s.subject,s.apple_owner,'preparing',t.device_id,t.public_key,?
        FROM icloud_hosted_replica_tickets t JOIN icloud_sessions s ON s.product=t.product AND s.subject=t.subject AND s.apple_owner=t.apple_owner
        WHERE t.product=? AND t.ticket_hash=? AND t.device_id=? AND t.claim_id=? AND t.expires_at>? AND t.operation='migration'
          AND s.lease_id IS NULL AND NOT EXISTS (SELECT 1 FROM icloud_execution_jobs j WHERE j.product=s.product AND j.subject=s.subject AND j.state IN ('claimed','indeterminate'))
        ON CONFLICT(product,subject) DO UPDATE SET state='preparing',device_id=excluded.device_id,public_key=excluded.public_key,
          epoch=NULL,native_revision=NULL,pending_device_id=NULL,pending_public_key=NULL,pending_native_revision=NULL,created_at=excluded.created_at
        WHERE icloud_hosted_authorities.state='aborted' AND icloud_hosted_authorities.apple_owner=excluded.apple_owner`)
        .bind(now,this.product.id,hash,deviceId,claim,now),
      db.prepare(`INSERT INTO icloud_hosted_replica_keys(product,subject,apple_owner,device_id,public_key,operation,legacy_intent_id,state,created_at)
        SELECT h.product,h.subject,h.apple_owner,h.device_id,h.public_key,'migration',t.legacy_intent_id,'pending',?
        FROM icloud_hosted_authorities h JOIN icloud_hosted_replica_tickets t ON h.product=t.product AND h.subject=t.subject
        WHERE h.product=? AND h.subject=? AND h.apple_owner=? AND h.device_id=? AND h.state='preparing' AND h.epoch IS NULL
          AND t.ticket_hash=? AND t.claim_id=? AND t.expires_at>?`)
        .bind(now,this.product.id,row.subject,row.apple_owner,deviceId,hash,claim,now),
      db.prepare(`DELETE FROM icloud_sessions WHERE product=? AND subject=? AND apple_owner=?
        AND EXISTS (SELECT 1 FROM icloud_hosted_replica_keys k WHERE k.product=icloud_sessions.product AND k.subject=icloud_sessions.subject
          AND k.apple_owner=icloud_sessions.apple_owner AND k.device_id=? AND k.state='pending')`)
        .bind(this.product.id,row.subject,row.apple_owner,deviceId),
      db.prepare(`DELETE FROM icloud_pairings WHERE product=? AND subject=? AND EXISTS
        (SELECT 1 FROM icloud_hosted_replica_keys k WHERE k.product=icloud_pairings.product AND k.subject=icloud_pairings.subject AND k.device_id=?)`)
        .bind(this.product.id,row.subject,deviceId),
      // Force the transaction to roll back even if an unexpected provider
      // operation reports zero changes without throwing. The fence is never
      // usable alongside a surviving legacy session.
      db.prepare(`UPDATE icloud_hosted_authorities SET state=CASE WHEN
        NOT EXISTS(SELECT 1 FROM icloud_sessions s WHERE s.product=icloud_hosted_authorities.product AND
          (s.subject=icloud_hosted_authorities.subject OR s.apple_owner=icloud_hosted_authorities.apple_owner))
        AND EXISTS(SELECT 1 FROM icloud_hosted_replica_keys k WHERE k.product=icloud_hosted_authorities.product AND
          k.subject=icloud_hosted_authorities.subject AND k.apple_owner=icloud_hosted_authorities.apple_owner AND
          k.device_id=icloud_hosted_authorities.device_id AND k.operation='migration' AND k.state='pending')
        THEN state ELSE NULL END WHERE product=? AND subject=? AND device_id=? AND state='preparing'`)
        .bind(this.product.id,row.subject,deviceId),
    ]);
    // Ticket/device cascades contribute to D1's change count. The final
    // transactional assertion already proves the old writer is gone.
    if (!admitted?.meta.changes || !keyAdded?.meta.changes || !removed?.meta.changes) throw failure("busy");
  }
  private async recordReplica(row: Ticket, deviceId: string, hash: string, claim: string) {
    if (row.operation === "migration" || (row.operation === "replace") !== Boolean(row.replaced_device_id)) throw failure("invalid_enrollment");
    const fence = await this.forSubject(row.subject);
    if (!fence || fence.apple_owner !== row.apple_owner || fence.epoch !== row.epoch) throw failure("consent_changed");
    const state = await this.status(fence);
    if (!isLive(state) || state.epoch !== row.epoch) throw failure("consent_changed");
    if (row.operation === "add" && state.state === "staging" && state.nativeAllowed) throw failure("busy");
    if(row.operation==="replace") {
      const target=checked(hostedAuthoritySchema,await this.service().authority(await this.principal(fence),{deviceId:row.replaced_device_id!}));
      if(!target.nativeAllowed||target.epoch!==state.epoch||target.nativeRevision!==state.nativeRevision)throw failure("consent_changed");
    }
    const now = Date.now();
    const added = await this.env.ICLOUD_DB.prepare(`INSERT INTO icloud_hosted_replica_keys
      (product,subject,apple_owner,device_id,public_key,operation,state,epoch,expected_native_revision,replaced_device_id,created_at)
      SELECT h.product,h.subject,h.apple_owner,t.device_id,t.public_key,t.operation,'pending',h.epoch,?,t.replaced_device_id,?
      FROM icloud_hosted_replica_tickets t JOIN icloud_hosted_authorities h ON h.product=t.product AND h.subject=t.subject AND h.apple_owner=t.apple_owner AND h.epoch=t.epoch
      WHERE t.product=? AND t.ticket_hash=? AND t.claim_id=? AND t.device_id=? AND t.expires_at>? AND t.operation=?
        AND h.state IN ('preparing','hosted')`)
      .bind(state.nativeRevision,now,this.product.id,hash,claim,deviceId,now,row.operation).run();
    if (added.meta.changes !== 1) throw failure("consent_changed");
  }

  private async legacyIntent(fence:HostedFence) {
    const row=await this.env.ICLOUD_DB.prepare(`SELECT legacy_intent_id FROM icloud_hosted_replica_keys
      WHERE product=? AND subject=? AND apple_owner=? AND device_id=? AND operation='migration'`)
      .bind(this.product.id,fence.subject,fence.apple_owner,fence.device_id).first<{legacy_intent_id:string}>();
    if(!row?.legacy_intent_id||!this.env.ANCHOR_LEGACY_FENCE)throw failure("unavailable");
    return {intentId:row.legacy_intent_id,subjectFingerprint:await digest(fence.subject)};
  }
  private async recordState(fence: HostedFence, state: HostedAuthority) {
    const selected = state.state === "cancelled" ? "aborted" : state.state === "active" ? "hosted" : fence.state;
    if (fence.state === "hosted" && selected === "aborted") throw failure("consent_changed");
    if(selected==="aborted") {
      const intent=await this.legacyIntent(fence);
      const released=checked(z.strictObject({released:z.literal(true)}),await this.env.ANCHOR_LEGACY_FENCE!.abort(intent));
      if(!released.released)throw failure("unavailable");
    }
    const changed = await this.env.ICLOUD_DB.prepare(`UPDATE icloud_hosted_authorities SET state=?,epoch=COALESCE(epoch,?),native_revision=MAX(COALESCE(native_revision,0),?)
      WHERE product=? AND subject=? AND apple_owner=? AND device_id=? AND (epoch IS NULL OR epoch=?)
        AND NOT(state='hosted' AND ?!='hosted') AND NOT(state='aborted' AND ?!='aborted')`)
      .bind(selected,state.epoch,state.nativeRevision,this.product.id,fence.subject,fence.apple_owner,fence.device_id,state.epoch,selected,selected).run();
    if (changed.meta.changes !== 1) throw failure("consent_changed");
  }
  async status(fence: HostedFence): Promise<HostedAuthority> {
    if (!fence.epoch && !this.canOperate(fence.subject)) throw failure("unavailable");
    if (!fence.epoch && await this.env.ICLOUD_DB.prepare("SELECT 1 FROM icloud_sessions WHERE product=? AND (subject=? OR apple_owner=?)")
      .bind(this.product.id,fence.subject,fence.apple_owner).first()) throw failure("busy");
    const principal = await this.principal(fence), service = this.service();
    if(!fence.epoch) {
      const intent=await this.legacyIntent(fence);
      const legacy=checked(z.strictObject({fenced:z.literal(true)}),await this.env.ANCHOR_LEGACY_FENCE!.commit(intent));
      if(!legacy.fenced)throw failure("unavailable");
    }
    const state = checked(hostedAuthoritySchema, !fence.epoch
      ? await service.prepare(principal,{migrationId:fence.device_id,deviceId:fence.device_id})
      : await service.authority(principal,{}));
    if (fence.epoch && state.epoch !== fence.epoch) throw failure("consent_changed");
    await this.recordState(fence,state);
    return state;
  }
  private async deviceStatus(device: Device): Promise<HostedAuthority> {
    const { fence, replica } = device, principal = await this.principal(fence), service = this.service();
    if (replica.replica_state === "pending") {
      if (!this.canOperate(fence.subject)) throw failure("unavailable");
      if (replica.operation === "migration") await this.status(fence);
      else {
        if (!replica.replica_epoch || replica.expected_native_revision === null || replica.replica_epoch !== fence.epoch) throw failure("invalid_device");
        const input: ReplicaChange = { operation: replica.operation, epoch: replica.replica_epoch, requestId: replica.device_id,
          deviceId: replica.device_id, expectedNativeRevision: replica.expected_native_revision,
          ...(replica.replaced_device_id ? {replacedDeviceId:replica.replaced_device_id} : {}) };
        try {
          const receipt = checked(changeReceipt,await service.changeReplica(principal,input));
          if (receipt.operation !== input.operation || receipt.deviceId !== input.deviceId ||
            receipt.replacedDeviceId !== (input.replacedDeviceId ?? null) || receipt.nativeRevision !== input.expectedNativeRevision + 1) throw failure("unavailable");
          if(receipt.replacedDeviceId)await this.env.ICLOUD_DB.prepare(`UPDATE icloud_hosted_replica_keys SET state='revoked'
            WHERE product=? AND subject=? AND epoch=? AND device_id=?`)
            .bind(this.product.id,fence.subject,input.epoch,receipt.replacedDeviceId).run();
        } catch(error) {
          if (!(error instanceof CloudKitError) || !["conflict","device_limit"].includes(error.code)) throw error;
          const current = checked(hostedAuthoritySchema,await service.authority(principal,{deviceId:replica.device_id}));
          // An exact rejected request cannot commit later after its monotonic
          // expected revision has passed. Do not strand a pending local key.
          if (current.epoch !== input.epoch || current.nativeAllowed ||
              isLive(current) && current.nativeRevision <= input.expectedNativeRevision && error.code !== "device_limit") throw error;
        }
      }
    }
    const state = checked(hostedAuthoritySchema,await service.authority(principal,{deviceId:replica.device_id}));
    if (replica.replica_epoch && state.epoch !== replica.replica_epoch || fence.epoch && state.epoch !== fence.epoch) throw failure("consent_changed");
    await this.recordState(fence,state);
    if (state.nativeAllowed && replica.replica_state === "revoked") throw failure("consent_changed");
    const updated = await this.env.ICLOUD_DB.prepare(`UPDATE icloud_hosted_replica_keys SET state=?,epoch=COALESCE(epoch,?)
      WHERE product=? AND device_id=? AND public_key=? AND (epoch IS NULL OR epoch=?) AND NOT(state='revoked' AND ?!='revoked')`)
      .bind(state.nativeAllowed ? "registered" : "revoked",state.epoch,this.product.id,replica.device_id,replica.public_key,state.epoch,
        state.nativeAllowed ? "registered" : "revoked").run();
    if (updated.meta.changes !== 1) throw failure("consent_changed");
    return state;
  }

  private permits(replica:Replica,action:Purpose) {
    return replica.replica_state === "registered" || action === "status" ||
      replica.replica_state === "revoked" && (action === "revoke" || action === "abort" || action === "erase" && replica.erase_digest !== null);
  }
  async challenge(input: z.infer<typeof challengeInput>) {
    const { replica } = await this.forDevice(input.deviceId);
    if (!this.permits(replica,input.purpose)) throw failure("invalid_device");
    return new HostedChallenges(this.product,this.env.ICLOUD_SESSION_SECRET).issue(input.deviceId,input.purpose);
  }
  private async authenticate(input: z.infer<typeof hostedSignedInput>, action: Purpose) {
    const device = await this.forDevice(input.deviceId), { replica, fence } = device;
    if (!this.permits(replica,action)) throw failure("invalid_device");
    const expiresAt = await new HostedChallenges(this.product,this.env.ICLOUD_SESSION_SECRET).verify(input.deviceId,action,input.challenge);
    if (encoder.encode(input.payload).byteLength > 600_000) throw failure("invalid_input");
    await verifySignature(this.product,replica.public_key,action,input.deviceId,input.challenge,input.payload,input.signature,hostedDomain);
    if (expiresAt <= Date.now()) throw failure("invalid_device");
    const inserted = await this.env.ICLOUD_DB.prepare(`INSERT INTO icloud_hosted_replays(product,device_id,challenge_hash,expires_at)
      SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM icloud_hosted_replica_keys k JOIN icloud_hosted_authorities h ON h.product=k.product AND h.subject=k.subject
        WHERE k.product=? AND k.device_id=? AND k.public_key=? AND k.subject=? AND k.apple_owner=h.apple_owner
        AND (k.epoch=h.epoch OR k.epoch IS NULL AND k.state='pending' AND k.device_id=h.device_id AND ?='status')
        AND (k.state='registered' OR ?='status' OR k.state='revoked' AND (? IN ('revoke','abort') OR ?='erase' AND k.erase_digest IS NOT NULL)))
      ON CONFLICT DO NOTHING`)
      .bind(this.product.id,input.deviceId,await digest(input.challenge),expiresAt,this.product.id,input.deviceId,replica.public_key,fence.subject,action,action,action,action).run();
    if (inserted.meta.changes !== 1 || expiresAt <= Date.now()) throw failure("invalid_device");
    return device;
  }
  async native(action: Purpose,input: z.infer<typeof hostedSignedInput>) {
    const device = await this.authenticate(input,action), args = hostedJson(input.payload);
    const { fence, replica } = device;
    const state = await this.deviceStatus(device);
    if (action === "status") { z.strictObject({}).parse(args); return state; }
    const service = this.service(), principal = await this.principal(fence);
    const grant = { deviceId: replica.device_id, epoch: state.epoch, nativeRevision: state.nativeRevision };
    const bind = <T extends {epoch:string}>(value: T) => {
      if (value.epoch !== state.epoch) throw failure("consent_changed");
      return {...value,grant};
    };
    if (action === "revoke") {
      bind(epochArgs.parse(args));
      if (!state.nativeAllowed) return state;
      if (!isLive(state)) throw failure("consent_changed");
      const requestId = await digest(`anchor-hosted-revoke:${state.epoch}:${replica.device_id}`);
      const receipt = checked(changeReceipt,await service.changeReplica(principal,{operation:"revoke",deviceId:replica.device_id,
        epoch:state.epoch,expectedNativeRevision:state.nativeRevision,requestId}));
      if (receipt.operation !== "revoke" || receipt.deviceId !== replica.device_id) throw failure("unavailable");
      return this.deviceStatus(device);
    }
    if (action === "abort") {
      const parsed = bind({...epochArgs.parse(args),confirm:true as const});
      if (state.state === "cancelled") return state;
      if (state.state !== "staging" || !state.nativeAllowed) throw failure("consent_changed");
      const result = checked(hostedAuthoritySchema,await service.abort(principal,parsed));
      if (result.epoch !== state.epoch || result.state !== "cancelled") throw failure("unavailable");
      await this.recordState(fence,result);
      return result;
    }
    if (action === "erase") {
      const parsed = eraseArgs.parse(args), payloadDigest = await digest(input.payload);
      if (parsed.epoch !== state.epoch) throw failure("consent_changed");
      let eraseRevision = replica.erase_revision;
      if (state.state === "active" && state.nativeAllowed) {
        if (replica.erase_digest && replica.erase_digest !== payloadDigest) throw failure("conflict");
        eraseRevision = state.nativeRevision;
        const stored = await this.env.ICLOUD_DB.prepare(`UPDATE icloud_hosted_replica_keys SET erase_digest=?,erase_revision=?
          WHERE product=? AND device_id=? AND epoch=? AND state='registered' AND (erase_digest IS NULL OR erase_digest=?)`)
          .bind(payloadDigest,eraseRevision,this.product.id,replica.device_id,state.epoch,payloadDigest).run();
        if (stored.meta.changes !== 1) throw failure("consent_changed");
      } else if (state.state !== "frozen" || replica.erase_digest !== payloadDigest || eraseRevision === null) throw failure("consent_changed");
      try {
        const result = checked(hostedAuthoritySchema,await service.erase(principal,{...parsed,grant:{...grant,nativeRevision:eraseRevision!}}));
        if (result.epoch !== state.epoch || result.state !== "frozen" || result.nativeAllowed || result.mcpAllowed) throw failure("unavailable");
        await this.recordState(fence,result);
        return result;
      } catch(error) {
        // Product definitive pre-commit rejection permits a corrected export.
        // Ambiguous outcomes retain the exact originally signed intent.
        if (error instanceof CloudKitError && ["conflict","consent_changed","invalid_input"].includes(error.code) && state.state === "active") {
          await this.env.ICLOUD_DB.prepare(`UPDATE icloud_hosted_replica_keys SET erase_digest=NULL,erase_revision=NULL
            WHERE product=? AND device_id=? AND epoch=? AND erase_digest=? AND erase_revision=?`)
            .bind(this.product.id,replica.device_id,state.epoch,payloadDigest,eraseRevision).run();
        }
        throw error;
      }
    }
    if (!state.nativeAllowed) throw failure("consent_changed");
    if (!this.canOperate(fence.subject)) throw failure("consent_changed");
    const required = action === "stage" || action === "activate" ? "staging" : "active";
    if (state.state !== required) throw failure("consent_changed");
    switch (action) {
      case "stage": return checked(recordsResult,await service.stage(principal,bind(stageArgs.parse(args))));
      case "activate": {
        const result = checked(hostedAuthoritySchema,await service.activate(principal,bind(activateArgs.parse(args))));
        if (result.epoch !== state.epoch || result.state !== "active") throw failure("unavailable");
        await this.recordState(fence,result);
        return result;
      }
      case "commit": return checked(recordsResult,await service.nativeCommit(principal,bind(commitArgs.parse(args))));
      case "changes": return checked(changesResult,await service.changes(principal,bind(changesArgs.parse(args))));
      case "semantic": {
        const parsed = semanticArgs.parse(args);
        if (Object.hasOwn(parsed.arguments,"epoch")||isAnchorHostedCalendarName(parsed.name)&&hasDuplicateJsonKeys(input.payload)) throw failure("invalid_input");
        const response = await service.nativeSemantic(principal,bind({...parsed,arguments:parseAnchorHostedTool(parsed.name,parsed.arguments,true) as typeof parsed.arguments}));
        if (isAnchorHostedCalendarName(parsed.name)&&parsed.name!=="anchor_hosted_calendar_apply"&&parsed.name!=="anchor_hosted_calendar_remove"&&parsed.name!=="anchor_hosted_calendar_resolve")
          return checkCalendarStatus(parsed.name,parsed.arguments,unwrap(response));
        if (parsed.name === "anchor_hosted_timer_status") return checkedNativeTimerStatus(response);
        if (parsed.name === "anchor_hosted_list_records") return checkedNativeGoalPage(response,parsed.arguments);
        if (parsed.name === "anchor_hosted_get_planner_day") {
          const data = checkedPlannerDay(response,parsed.arguments);
          if (encoder.encode(JSON.stringify(data)).byteLength > 300_000) throw failure("unavailable");
          return data;
        }
        if (["anchor_hosted_get_quarter_goal_review","anchor_hosted_list_quarter_review_items","anchor_hosted_get_category_drift"].includes(parsed.name)) {
          const data=checkQuarterReview(parsed.name,parsed.arguments,unwrap(response));
          if(encoder.encode(JSON.stringify(data)).byteLength>300_000)throw failure("unavailable");
          return data;
        }
        return checkedSemantic(parsed.name,response,parsed.arguments);
      }
      case "authorize-mcp": {
        const parsed = authorizeArgs.parse(args);
        if (state.mcpAllowed ? state.consentRevision !== parsed.consentRevision + 1 : state.consentRevision !== parsed.consentRevision) throw failure("consent_changed");
        const result = checked(hostedAuthoritySchema,await service.authorizeMcp(principal,bind({epoch:parsed.epoch,expectedConsentRevision:parsed.consentRevision,confirm:true})));
        if (result.epoch !== state.epoch || !result.mcpAllowed || result.consentRevision !== parsed.consentRevision + 1) throw failure("unavailable");
        return result;
      }
    }
  }

  async listReplicas(fence:HostedFence,afterDeviceId?:string) {
    const state = await this.status(fence);
    const rows = await this.env.ICLOUD_DB.prepare(`SELECT device_id,state FROM icloud_hosted_replica_keys
      WHERE product=? AND subject=? AND (epoch=? OR epoch IS NULL AND device_id=?) AND state!='revoked' AND device_id>?
      ORDER BY device_id LIMIT 21`)
      .bind(this.product.id,fence.subject,state.epoch,fence.device_id,afterDeviceId??"").all<{device_id:string;state:string}>();
    const principal = await this.principal(fence), page=rows.results.slice(0,20);
    const devices = await Promise.all(page.map(async row=>{
      const current = checked(hostedAuthoritySchema,await this.service().authority(principal,{deviceId:row.device_id}));
      if (current.epoch !== state.epoch) throw failure("consent_changed");
      if(row.state==="registered"&&!current.nativeAllowed)await this.env.ICLOUD_DB.prepare(`UPDATE icloud_hosted_replica_keys SET state='revoked'
        WHERE product=? AND subject=? AND epoch=? AND device_id=? AND state='registered'`)
        .bind(this.product.id,fence.subject,state.epoch,row.device_id).run();
      return {deviceId:row.device_id,active:current.nativeAllowed,pending:row.state==="pending"&&!current.nativeAllowed};
    }));
    return {devices,nextAfterDeviceId:rows.results.length>20?page[19]!.device_id:null};
  }
  async revokeReplica(fence:HostedFence,authorization:string,deviceId:string) {
    const state = await this.status(fence), target = await this.forDevice(deviceId);
    if (target.fence.subject !== fence.subject || target.fence.epoch !== state.epoch || !isLive(state)) throw failure("invalid_device");
    const principal = await this.principal(fence), current = checked(hostedAuthoritySchema,await this.service().authority(principal,{deviceId}));
    if (!current.nativeAllowed) {
      if (target.replica.replica_state === "pending") {
        // A pending exact intent may still commit. Only a newer product
        // membership revision conclusively prevents its original commit.
        if (target.replica.expected_native_revision === null ||
            current.nativeRevision <= target.replica.expected_native_revision) throw failure("busy");
        await this.env.ICLOUD_DB.prepare(`UPDATE icloud_hosted_replica_keys SET state='revoked' WHERE product=? AND device_id=? AND epoch=? AND state='pending'`)
          .bind(this.product.id,deviceId,state.epoch).run();
      }
      return {deviceId,revoked:true};
    }
    const requestId = await digest(`anchor-hosted-revoke:${state.epoch}:${deviceId}`);
    const receipt = checked(changeReceipt,await this.service().revokeReplicaMcp(principal,{authorization,epoch:state.epoch,
      expectedNativeRevision:current.nativeRevision,requestId,deviceId}));
    if (receipt.operation !== "revoke" || receipt.deviceId !== deviceId) throw failure("unavailable");
    const after = await this.deviceStatus(target);
    if (after.nativeAllowed) throw failure("consent_changed");
    return {deviceId,revoked:true};
  }

  async mcp(fence:HostedFence, authorization:string, name:string, args:unknown, write:boolean, writesAvailable:boolean) {
    const state = await this.status(fence), principal = await this.principal(fence);
    if (name === "get_icloud_connection" || name === "get_hosted_journal_status") {
      z.strictObject({}).parse(args);
      const available = this.canOperate(fence.subject) && state.state === "active" && state.mcpAllowed;
      return { data: { backend:"hosted-journal",connected:available,journalReady:available,state:state.state,mcpAllowed:state.mcpAllowed,
        writesAvailable:available&&writesAvailable,nativeAllowed:state.nativeAllowed,deviceExecution:{available:false,jobsEnabled:false,device:null},
        supportedTools:[...anchorHostedJournalTools],logicalTimer:true,deviceEffectsConfirmed:false } };
    }
    if (name === "revoke_hosted_journal_access") {
      z.strictObject({confirm:z.literal(true)}).parse(args);
      if (state.state !== "active") throw failure("consent_changed");
      const result = state.mcpAllowed ? checked(hostedAuthoritySchema,await this.service().revokeMcp(principal,{authorization,epoch:state.epoch,expectedConsentRevision:state.consentRevision})) : state;
      if (result.epoch !== state.epoch || result.mcpAllowed) throw failure("unavailable");
      return {data:{backend:"hosted-journal",mcpAllowed:false,journalReady:result.state==="active"}};
    }
    if (!anchorHostedJournalTools.has(name)) throw failure("unsupported");
    if (!this.canOperate(fence.subject) || state.state !== "active" || !state.mcpAllowed) throw failure("consent_changed");
    const parsed = parseAnchorHostedTool(name,args);
    try {
      const response = await this.service().tool(principal,{authorization,epoch:state.epoch,consentRevision:state.consentRevision,name,arguments:parsed});
      const data = checkedMcpData(name,response,parsed);
      if (encoder.encode(JSON.stringify(data)).byteLength > 300_000) throw failure(write?"indeterminate":"unavailable");
      return {data,state:write?"applied" as const:"read" as const};
    } catch(error) {
      if (write && (!(error instanceof CloudKitError) || ["unavailable","execution_unconfirmed"].includes(error.code))) throw failure("indeterminate");
      if (error instanceof CloudKitError) throw error;
      throw failure("unavailable");
    }
  }
  async request(path:string,input:unknown) {
    switch(path) {
      case "/icloud/hosted/enroll/start": return this.start(anchorEnrollmentStart.parse(input));
      case "/icloud/hosted/enroll/finish": return this.finish(hostedEnrollmentFinish.parse(input));
      case "/icloud/hosted/challenge": return this.challenge(challengeInput.parse(input));
      default: return this.native(purpose.parse(path.slice("/icloud/hosted/".length)),hostedSignedInput.parse(input));
    }
  }
}
