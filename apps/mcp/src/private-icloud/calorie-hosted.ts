import { CalorieScreen } from "./calorie-screen.js";
import { z } from "zod";
import { CloudKitError, verifyNativeAppleIdentity, type CloudKitProduct } from "./cloudkit.js";
import { importDeviceKey, verifySignature } from "./device.js";
import { calorieHostedActionNames, parseCalorieHostedAction, checkCalorieHostedActionResult } from "./calorie-hosted-actions.js";
import { digest, randomTicket } from "./session.js";

import { HostedChallenges, hostedDomain as domain, hostedEnrollmentLifetime as lifetime, hostedTicket as hexTicket,
  hostedEnrollmentStart as enrollmentStart, hostedEnrollmentFinish as enrollmentFinish, hostedSignedInput as signedInput,
  hostedEpoch as epoch, hostedInteger as integer, hostedRevision as positiveRevision, hostedAuthoritySchema as authoritySchema,
  hostedJson as json, hostedIso as iso, type HostedAuthority, type HostedPrincipal, type HostedProofBindings, type HostedFence, hostedFenceFields as fenceFields } from "./hosted-proof.js";

const encoder = new TextEncoder();
const purpose = z.enum(["status", "stage", "activate", "commit", "changes", "abort", "revoke", "erase", "authorize-mcp", "semantic"]);
const challengeInput = z.strictObject({ deviceId: hexTicket, purpose });
const nonnegativeInteger = integer.min(0);
const recordKind = z.enum(["food", "foodEntry", "waterEntry", "weightEntry", "routine", "checkIn", "goalCycle", "profile", "cycleContext", "theme", "dailyNote", "workout", "labReport", "healthAccess"]);
const recordIdentity = z.object({ kind: recordKind, id: z.string().min(1).max(50) });
const payload = z.string().max(100_000).nullable();
const record = recordIdentity.extend({ version: epoch, modifiedAt: integer, payload }).strict();
const recordsResult = z.strictObject({ records: z.array(record).max(20), sequence: nonnegativeInteger });
const changesResult = z.strictObject({ changes: z.array(z.strictObject({ sequence: positiveRevision, record })).max(20), nextCursor: nonnegativeInteger, hasMore: z.boolean() });
const stageArgs = z.strictObject({
  epoch, requestId: epoch,
  records: z.array(recordIdentity.extend({ payload, sourceModifiedAt: integer }).strict()).min(1).max(20),
});
const activateArgs = z.strictObject({ epoch, count: integer.min(3).max(20_000), digest: hexTicket });
const commitArgs = z.strictObject({
  epoch, requestId: epoch,
  mutations: z.array(recordIdentity.extend({ expectedVersion: epoch.nullable(), payload }).strict()).min(1).max(20),
});
const changesArgs = z.strictObject({ epoch, cursor: nonnegativeInteger, limit: integer.min(1).max(20) });
const epochArgs = z.strictObject({ epoch });
const authorizeMcpArgs = z.strictObject({ epoch, consentRevision: positiveRevision, confirm: z.literal(true) });
const eraseArgs = z.strictObject({ epoch, sequence: nonnegativeInteger, count: integer.min(0).max(20_000), digest: hexTicket, confirm: z.literal(true) });
export type { HostedAuthority, HostedPrincipal } from "./hosted-proof.js";
type Purpose = z.infer<typeof purpose>;
type NativeGrant<T> = T & { nativeRevision: number };
type McpGrant = { authorization: string; epoch: string; consentRevision: number };

/** Private WorkerEntrypoint RPC. Never invoke this product API over a public
 * HTTP URL. Its MCP methods independently verify the forwarded bearer. */
export interface CalorieHostedJournalService {
  prepare(principal: HostedPrincipal, input: { migrationId: string }): Promise<unknown>;
  authority(principal: HostedPrincipal): Promise<unknown>;
  stage(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof stageArgs>>): Promise<unknown>;
  activate(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof activateArgs>>): Promise<unknown>;
  nativeCommit(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof commitArgs>>): Promise<unknown>;
  changes(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof changesArgs>>): Promise<unknown>;
  abort(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof epochArgs>>): Promise<unknown>;
  revokeNative(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof epochArgs>>): Promise<unknown>;
  erase(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof eraseArgs>>): Promise<unknown>;
  authorizeMcp(principal: HostedPrincipal, input: NativeGrant<z.infer<typeof authorizeMcpArgs>>): Promise<unknown>;
  reauthorizeNative(principal: HostedPrincipal, input: { epoch: string; expectedNativeRevision: number; recoveryId: string }): Promise<unknown>;
  tool(principal: HostedPrincipal, input: McpGrant & { tool: string; args: unknown }): Promise<unknown>;
  revokeMcp(principal: HostedPrincipal, input: McpGrant): Promise<unknown>;
}

export interface HostedJournalBindings extends HostedProofBindings {
  CALORIE_HOSTED_JOURNAL?: CalorieHostedJournalService | undefined;
  CALORIE_HOSTED_JOURNAL_ENABLED?: string;
  ICLOUD_QUALIFICATION_SUBJECT?: string;
}

type Fence = HostedFence;
type Ticket = { purpose: "migration" | "recovery"; authority_epoch: string | null; subject: string; apple_owner: string; expires_at: number; device_id: string | null; public_key: string | null; challenge: string | null };

export const hostedJournalTools = new Set([
  "request_app_screenshot", "get_daily_nutrition", "get_nutrition_history", "search_saved_foods", "list_goal_cycles",
  "list_journal_records", "get_journal_record_schema", "get_journal_record", "create_journal_record",
  "update_journal_record", "delete_journal_record", "log_saved_food", ...calorieHostedActionNames,
]);
const safeErrors: Record<string, string> = {
  invalid_input: "Check the exact hosted journal request.",
  invalid_record: "Check the hosted journal record schema.",
  too_many_records: "The hosted journal record limit was reached.",
  execution_unconfirmed: "The hosted result is uncertain. Resolve it using the original request identity.",
  invalid_device: "The hosted journal device is not authorized.",
  invalid_enrollment: "Start a new hosted journal enrollment from the MCP.",
  account_mismatch: "Use the Apple Account already paired with Calorie.",
  reconnect_required: "Pair your Apple Account before starting hosted journal migration.",
  insufficient_scope: "Hosted journal access requires explicit delegated consent.",
  unauthorized: "Hosted journal authorization is unavailable.",
  conflict: "The hosted journal record changed. Read its current version before retrying.",
  consent_changed: "Hosted journal consent changed.",
  not_found: "The hosted journal record was not found.",
  unsupported: "This hosted journal operation is unavailable.",
  busy: "An operation is in progress. Resolve it before continuing.",
  invalid_manifest: "The migrated journal snapshot did not match its manifest.",
  migration_conflict: "The migration state changed. Check the current hosted journal state.",
  indeterminate: "The hosted result is uncertain. Resolve it using the original request or record identity.",
  unavailable: "The hosted journal service is temporarily unavailable.",
};
function failure(code: string): CloudKitError {
  const recognized = Object.hasOwn(safeErrors, code) ? code : "unavailable";
  return new CloudKitError(recognized, safeErrors[recognized]!);
}
/** Product RPC errors are deliberately reduced to known codes. Never surface
 * untrusted provider exceptions or raw payloads in an MCP/native error. */
function unwrap(value: unknown): unknown {
  const parsed = z.discriminatedUnion("ok", [
    z.strictObject({ ok: z.literal(false), error: z.object({ code: z.string() }).passthrough() }),
    z.strictObject({ ok: z.literal(true), data: z.unknown() }),
  ]).safeParse(value);
  if (!parsed.success) throw failure("unavailable");
  if (!parsed.data.ok) throw failure(parsed.data.error.code);
  return parsed.data.data;
}
function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(unwrap(value));
  if (!parsed.success) throw failure("unavailable");
  return parsed.data;
}

export class CalorieHostedJournal {
  constructor(private readonly product: CloudKitProduct, private readonly env: HostedJournalBindings) {}

  private canOperate(subject: string) {
    return this.env.CALORIE_HOSTED_JOURNAL_ENABLED === "qualification" &&
      subject === this.env.ICLOUD_QUALIFICATION_SUBJECT && Boolean(this.env.CALORIE_HOSTED_JOURNAL);
  }
  canStart(subject: string) {
    return this.canOperate(subject) && Boolean(this.env.ICLOUD_NATIVE_API_TOKEN &&
      this.env.ICLOUD_NATIVE_API_TOKEN !== this.env.CLOUDKIT_API_TOKEN);
  }
  private service() {
    if (!this.env.CALORIE_HOSTED_JOURNAL) throw failure("unavailable");
    return this.env.CALORIE_HOSTED_JOURNAL;
  }
  private async principal(fence: Fence): Promise<HostedPrincipal> {
    return { issuer: this.env.AUTH0_ISSUER, subject: fence.subject, appleOwnerFingerprint: await digest(fence.apple_owner) };
  }
  async forSubject(subject: string) {
    return this.env.ICLOUD_DB.prepare(`SELECT ${fenceFields} FROM icloud_hosted_authorities WHERE product=? AND subject=? AND state!='aborted'`)
      .bind(this.product.id, subject).first<Fence>();
  }
  private async forDevice(deviceId: string) {
    const row = await this.env.ICLOUD_DB.prepare(`SELECT ${fenceFields} FROM icloud_hosted_authorities WHERE product=? AND (device_id=? OR pending_device_id=?)`)
      .bind(this.product.id, deviceId, deviceId).first<Fence>();
    if (row) return row;
    // A pending proof may still complete. An invalid_device after its expiry
    // is definitive; the freeze transaction cannot accept an expired ticket.
    if (await this.env.ICLOUD_DB.prepare("SELECT 1 FROM icloud_hosted_tickets WHERE product=? AND device_id=? AND expires_at>?")
      .bind(this.product.id, deviceId, Date.now()).first()) throw failure("busy");
    throw failure("invalid_device");
  }

  async cleanup() {
    await this.env.ICLOUD_DB.batch([
      this.env.ICLOUD_DB.prepare("DELETE FROM icloud_hosted_tickets WHERE product=? AND expires_at<=?").bind(this.product.id, Date.now()),
      this.env.ICLOUD_DB.prepare("DELETE FROM icloud_hosted_replays WHERE product=? AND expires_at<=?").bind(this.product.id, Date.now()),
    ]);
    await this.env.ICLOUD_DB.prepare("DELETE FROM calorie_screen_requests WHERE expires_at<=?").bind(Date.now()).run();
  }

  async begin(subject: string, recovery = false) {
    if (!this.canStart(subject)) throw failure("unavailable");
    const fence = await this.forSubject(subject);
    if (recovery ? !fence : Boolean(fence)) throw failure("unavailable");
    if (recovery && fence && !["staging", "active"].includes((await this.status(fence)).state)) throw failure("consent_changed");
    const ticket = randomTicket(), now = Date.now(), expiresAt = now + lifetime;
    const saved = await this.env.ICLOUD_DB.prepare(`INSERT INTO icloud_hosted_tickets (product,subject,apple_owner,purpose,authority_epoch,ticket_hash,expires_at)
      SELECT product,subject,apple_owner,?,${recovery ? "epoch" : "NULL"},?,? FROM ${recovery ? "icloud_hosted_authorities" : "icloud_sessions"} WHERE product=? AND subject=? ${recovery ? "AND state IN ('preparing','hosted')" : ""}
      ON CONFLICT(product,subject) DO UPDATE SET apple_owner=excluded.apple_owner,purpose=excluded.purpose,authority_epoch=excluded.authority_epoch,ticket_hash=excluded.ticket_hash,expires_at=excluded.expires_at,
        device_id=NULL,public_key=NULL,challenge=NULL,claim_id=NULL
      WHERE icloud_hosted_tickets.claim_id IS NULL OR icloud_hosted_tickets.expires_at<=?`)
      .bind(recovery ? "recovery" : "migration", await digest(ticket), expiresAt, this.product.id, subject, now).run();
    if (saved.meta.changes !== 1) {
      if (!recovery && !await this.env.ICLOUD_DB.prepare("SELECT 1 FROM icloud_sessions WHERE product=? AND subject=?").bind(this.product.id, subject).first()) {
        throw failure("reconnect_required");
      }
      throw failure("busy");
    }
    return { ticket, expiresAt: iso(expiresAt) };
  }

  private async ticket(ticketHash: string) {
    const row = await this.env.ICLOUD_DB.prepare(`SELECT t.purpose,t.authority_epoch,t.subject,t.apple_owner,t.expires_at,t.device_id,t.public_key,t.challenge
      FROM icloud_hosted_tickets t
      WHERE t.product=? AND t.ticket_hash=? AND t.expires_at>? AND t.claim_id IS NULL
      AND ((t.purpose='migration' AND EXISTS (SELECT 1 FROM icloud_sessions s WHERE s.product=t.product AND s.subject=t.subject AND s.apple_owner=t.apple_owner))
        OR (t.purpose='recovery' AND EXISTS (SELECT 1 FROM icloud_hosted_authorities h WHERE h.product=t.product AND h.subject=t.subject AND h.apple_owner=t.apple_owner AND h.epoch=t.authority_epoch AND h.state IN ('preparing','hosted'))))`)
      .bind(this.product.id, ticketHash, Date.now()).first<Ticket>();
    if (!row || !this.canStart(row.subject)) throw failure("invalid_enrollment");
    return row;
  }
  async start(input: z.infer<typeof enrollmentStart>) {
    await importDeviceKey(input.publicKey);
    const ticketHash = await digest(input.ticket);
    const before = await this.ticket(ticketHash);
    if (!before.public_key) {
      await this.env.ICLOUD_DB.prepare(`UPDATE icloud_hosted_tickets SET device_id=?,public_key=?,challenge=?
        WHERE product=? AND ticket_hash=? AND expires_at>? AND claim_id IS NULL AND public_key IS NULL`)
        .bind(randomTicket(), input.publicKey, randomTicket(), this.product.id, ticketHash, Date.now()).run();
    }
    const row = await this.ticket(ticketHash);
    if (!row.device_id || !row.challenge || row.public_key !== input.publicKey) throw failure("invalid_enrollment");
    return { deviceId: row.device_id, challenge: row.challenge, apiToken: this.env.ICLOUD_NATIVE_API_TOKEN!,
      appleOwnerFingerprint: await digest(row.apple_owner),
      expiresAt: iso(row.expires_at), serverNow: iso(Date.now()) };
  }

  async finish(input: z.infer<typeof enrollmentFinish>) {
    const ticketHash = await digest(input.ticket);
    const row = await this.ticket(ticketHash);
    if (!row.public_key || row.device_id !== input.deviceId || row.challenge !== input.challenge) throw failure("invalid_enrollment");
    await verifySignature(this.product, row.public_key, "enroll", input.deviceId, input.challenge, input.webToken, input.signature, domain);
    const claim = randomTicket();
    const match = [this.product.id, ticketHash, input.deviceId, input.challenge] as const;
    const db = this.env.ICLOUD_DB;
    const claimed = await db.prepare(`UPDATE icloud_hosted_tickets SET claim_id=? WHERE product=? AND ticket_hash=? AND device_id=? AND challenge=?
      AND claim_id IS NULL AND expires_at>?`).bind(claim, ...match, Date.now()).run();
    if (claimed.meta.changes !== 1) throw failure("invalid_enrollment");
    try {
      const verifiedOwner = await verifyNativeAppleIdentity(this.product, this.env.ICLOUD_NATIVE_API_TOKEN!, input.webToken, "current");
      if (verifiedOwner !== row.apple_owner) throw failure("account_mismatch");
      if (!this.canStart(row.subject)) throw failure("unavailable");
      if (row.purpose === "recovery") return await this.finishRecovery(row, input.deviceId, ticketHash, claim);
      const now = Date.now();
      // Fence admission and session deletion share one D1 transaction. Every
      // direct/renewal lease, relay claim or pairing commit either precedes
      // this transaction or loses its owner session. No uncertain job is
      // discarded to make the cutover appear successful.
      const [admitted, removed] = await db.batch([
        db.prepare(`INSERT INTO icloud_hosted_authorities (product,subject,apple_owner,state,device_id,public_key,created_at)
          SELECT s.product,s.subject,s.apple_owner,'preparing',t.device_id,t.public_key,?
          FROM icloud_hosted_tickets t JOIN icloud_sessions s ON s.product=t.product AND s.subject=t.subject AND s.apple_owner=t.apple_owner
          WHERE t.product=? AND t.ticket_hash=? AND t.device_id=? AND t.challenge=? AND t.claim_id=? AND t.expires_at>? AND t.purpose='migration'
            AND s.lease_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM icloud_execution_jobs j WHERE j.product=s.product AND j.subject=s.subject AND j.state IN ('claimed','indeterminate'))
          ON CONFLICT(product,subject) DO UPDATE SET state='preparing',device_id=excluded.device_id,public_key=excluded.public_key,
            epoch=NULL,native_revision=NULL,pending_device_id=NULL,pending_public_key=NULL,pending_native_revision=NULL,created_at=excluded.created_at
          WHERE icloud_hosted_authorities.state='aborted' AND icloud_hosted_authorities.apple_owner=excluded.apple_owner`)
          .bind(now, ...match, claim, now),
        db.prepare(`DELETE FROM icloud_sessions WHERE product=? AND subject=? AND apple_owner=?
          AND EXISTS (SELECT 1 FROM icloud_hosted_authorities h WHERE h.product=icloud_sessions.product AND h.subject=icloud_sessions.subject
            AND h.apple_owner=icloud_sessions.apple_owner AND h.device_id=? AND h.state='preparing')`)
          .bind(this.product.id, row.subject, row.apple_owner, input.deviceId),
        db.prepare(`DELETE FROM icloud_pairings WHERE product=? AND subject=? AND EXISTS
          (SELECT 1 FROM icloud_hosted_authorities h WHERE h.product=icloud_pairings.product AND h.subject=icloud_pairings.subject
            AND h.device_id=? AND h.state='preparing')`).bind(this.product.id, row.subject, input.deviceId),
        // The final NOT NULL constraint is a transactional assertion: an
        // admitted fence cannot survive an unexpectedly ignored session deletion.
        db.prepare(`UPDATE icloud_hosted_authorities SET state=CASE WHEN NOT EXISTS(
          SELECT 1 FROM icloud_sessions s WHERE s.product=icloud_hosted_authorities.product AND
          (s.subject=icloud_hosted_authorities.subject OR s.apple_owner=icloud_hosted_authorities.apple_owner))
          THEN state ELSE NULL END WHERE product=? AND subject=? AND device_id=? AND state='preparing'`)
          .bind(this.product.id,row.subject,input.deviceId),
      ]);
      // D1 reports the cascaded ticket/device/job deletes in meta.changes as
      // well as the exact one session row. The SQL assertion verifies absence.
      if (!admitted?.meta.changes || !removed?.meta.changes) throw failure("busy");
      const fence = await this.forDevice(input.deviceId);
      return { deviceId: input.deviceId, authority: await this.status(fence) };
    } finally {
      // The signed proof is one-shot, even if the product acknowledgement
      // was lost. A persisted fence can be recovered using the signer.
      await db.prepare("DELETE FROM icloud_hosted_tickets WHERE product=? AND ticket_hash=? AND claim_id=?")
        .bind(this.product.id, ticketHash, claim).run();
    }
  }

  private async finishRecovery(row: Ticket, deviceId: string, ticketHash: string, claim: string) {
    const fence = await this.forSubject(row.subject);
    if (!fence || fence.apple_owner !== row.apple_owner || fence.epoch !== row.authority_epoch || !row.public_key) throw failure("invalid_enrollment");
    const state = await this.status(fence);
    if (!["staging", "active"].includes(state.state) || !fence.epoch || fence.epoch !== state.epoch) throw failure("consent_changed");
    const changed = await this.env.ICLOUD_DB.prepare(`UPDATE icloud_hosted_authorities SET pending_device_id=?,pending_public_key=?,pending_native_revision=?
      WHERE product=? AND subject=? AND apple_owner=? AND state IN ('preparing','hosted') AND epoch=?
        AND EXISTS (SELECT 1 FROM icloud_hosted_tickets t WHERE t.product=icloud_hosted_authorities.product
          AND t.subject=icloud_hosted_authorities.subject AND t.apple_owner=icloud_hosted_authorities.apple_owner AND t.authority_epoch=icloud_hosted_authorities.epoch AND t.purpose='recovery'
          AND t.ticket_hash=? AND t.claim_id=? AND t.device_id=? AND t.expires_at>?)`)
      .bind(deviceId, row.public_key, state.nativeRevision, this.product.id, row.subject, row.apple_owner,
        fence.epoch, ticketHash, claim, deviceId, Date.now()).run();
    if (changed.meta.changes !== 1) throw failure("consent_changed");
    return { deviceId, authority: await this.recover(await this.forDevice(deviceId), deviceId) };
  }
  private async recover(fence: Fence, deviceId: string) {
    if (!this.canOperate(fence.subject) || fence.pending_device_id !== deviceId || !fence.pending_public_key || !fence.epoch || fence.pending_native_revision === null) throw failure("invalid_device");
    const result = checked(authoritySchema, await this.service().reauthorizeNative(await this.principal(fence), {
      epoch: fence.epoch, expectedNativeRevision: fence.pending_native_revision, recoveryId: deviceId,
    }));
    if (result.epoch !== fence.epoch || !["staging", "active"].includes(result.state) || !result.nativeAllowed || result.nativeRevision <= fence.pending_native_revision) throw failure("consent_changed");
    const changed = await this.env.ICLOUD_DB.prepare(`UPDATE icloud_hosted_authorities SET device_id=pending_device_id,public_key=pending_public_key,
      native_revision=?,pending_device_id=NULL,pending_public_key=NULL,pending_native_revision=NULL
      WHERE product=? AND subject=? AND apple_owner=? AND epoch=? AND pending_device_id=? AND pending_public_key=? AND pending_native_revision=?`)
      .bind(result.nativeRevision, this.product.id, fence.subject, fence.apple_owner, fence.epoch, deviceId, fence.pending_public_key, fence.pending_native_revision).run();
    if (changed.meta.changes !== 1) {
      const current = await this.forDevice(deviceId);
      if (current.device_id !== deviceId || current.native_revision !== result.nativeRevision || current.pending_device_id) throw failure("consent_changed");
    }
    return result;
  }

  async challenge(input: z.infer<typeof challengeInput>) {
    const fence = await this.forDevice(input.deviceId);
    if ((fence.state === "aborted" || fence.pending_device_id) && input.purpose !== "status") throw failure("invalid_device");
    return new HostedChallenges(this.product, this.env.ICLOUD_SESSION_SECRET).issue(input.deviceId, input.purpose);
  }

  private async authenticate(input: z.infer<typeof signedInput>, action: Purpose) {
    const fence = await this.forDevice(input.deviceId);
    if ((fence.state === "aborted" || fence.pending_device_id) && action !== "status") throw failure("invalid_device");
    const expiresAt = await new HostedChallenges(this.product, this.env.ICLOUD_SESSION_SECRET).verify(input.deviceId, action, input.challenge);
    if (encoder.encode(input.payload).byteLength > 600_000) throw failure("invalid_input");
    const key = fence.pending_device_id === input.deviceId ? fence.pending_public_key : fence.public_key;
    if (!key) throw failure("invalid_device");
    await verifySignature(this.product, key, action, input.deviceId, input.challenge, input.payload, input.signature, domain);
    if (expiresAt <= Date.now()) throw failure("invalid_device");
    const inserted = await this.env.ICLOUD_DB.prepare(`INSERT INTO icloud_hosted_replays (product,device_id,challenge_hash,expires_at)
      SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM icloud_hosted_authorities h WHERE h.product=? AND h.subject=?
        AND ((h.device_id=? AND h.public_key=? AND (h.pending_device_id IS NULL OR ?='status'))
          OR (h.pending_device_id=? AND h.pending_public_key=? AND ?='status')))
      ON CONFLICT DO NOTHING`).bind(this.product.id, input.deviceId, await digest(input.challenge), expiresAt,
        this.product.id, fence.subject, input.deviceId, key, action, input.deviceId, key, action).run();
    if (inserted.meta.changes !== 1 || expiresAt <= Date.now()) throw failure("invalid_device");
    return fence;
  }

  /** Recover a lost prepare/activation/abort acknowledgement from the product.
   * A fence with no product epoch is already closed to iCloud. */
  async status(fence: Fence): Promise<HostedAuthority> {
    if (fence.epoch === null && !this.canOperate(fence.subject)) throw failure("unavailable");
    if (fence.epoch === null && await this.env.ICLOUD_DB.prepare(`SELECT 1 FROM icloud_sessions WHERE product=? AND (subject=? OR apple_owner=?)`)
      .bind(this.product.id,fence.subject,fence.apple_owner).first()) throw failure("busy");
    const principal = await this.principal(fence);
    const service = this.service();
    const state = checked(authoritySchema, fence.epoch === null
      ? await service.prepare(principal, { migrationId: fence.device_id })
      : await service.authority(principal));
    if (fence.epoch !== null && state.epoch !== fence.epoch) throw failure("consent_changed");
    if (fence.epoch === null || state.state === "active" || state.state === "cancelled" || state.state === "frozen") await this.recordState(fence, state);
    return state;
  }
  private async recordState(fence: Fence, state: HostedAuthority) {
    const selected = state.state === "cancelled" ? "aborted" : state.state === "active" ? "hosted" : fence.state;
    // A confirmed active hosted authority cannot return to iCloud via abort.
    if (fence.state === "hosted" && selected === "aborted") throw failure("consent_changed");
    const discardPending = selected === "aborted" || state.state === "frozen";
    const changed = await this.env.ICLOUD_DB.prepare(`UPDATE icloud_hosted_authorities SET state=?,epoch=COALESCE(epoch,?),native_revision=COALESCE(native_revision,?),
      pending_device_id=CASE WHEN ?=1 THEN NULL ELSE pending_device_id END,
      pending_public_key=CASE WHEN ?=1 THEN NULL ELSE pending_public_key END,
      pending_native_revision=CASE WHEN ?=1 THEN NULL ELSE pending_native_revision END
      WHERE product=? AND subject=? AND apple_owner=? AND device_id=? AND (epoch IS NULL OR epoch=?)
        AND NOT (state='hosted' AND ?!='hosted') AND NOT (state='aborted' AND ?!='aborted')`)
      .bind(selected, state.epoch, state.nativeRevision, discardPending ? 1 : 0, discardPending ? 1 : 0, discardPending ? 1 : 0, this.product.id, fence.subject, fence.apple_owner, fence.device_id, state.epoch, selected, selected).run();
    if (changed.meta.changes !== 1) throw failure("consent_changed");
  }

  async native(action: Purpose, input: z.infer<typeof signedInput>) {
    const fence = await this.authenticate(input, action);
    const args = json(input.payload);
    if (action === "status") {
      z.strictObject({}).parse(args);
      if (fence.pending_device_id === input.deviceId) return this.recover(fence, input.deviceId);
      const state = await this.status(fence);
      const current = await this.forDevice(input.deviceId);
      if (current.pending_device_id || current.native_revision !== state.nativeRevision) return { ...state, nativeAllowed:false };
      // Screen sharing is optional. A relay outage must never interrupt sync.
      if (this.canOperate(fence.subject) && state.state === "active" && state.nativeAllowed && state.mcpAllowed && current.state === "hosted") {
        const screenRequest = await new CalorieScreen(this.env,current,state).pending().catch(() => undefined);
        if (screenRequest) return { ...state, screenRequest };
      }
      return state;
    }
    const state = await this.status(fence);
    if (fence.state === "aborted" || fence.epoch === null) throw failure("consent_changed");
    if (action === "authorize-mcp") {
      const parsed = authorizeMcpArgs.parse(args);
      if (!this.canOperate(fence.subject) || fence.state !== "hosted" || state.state !== "active" ||
        parsed.epoch !== state.epoch || !state.nativeAllowed || fence.native_revision !== state.nativeRevision ||
        (state.mcpAllowed ? state.consentRevision !== parsed.consentRevision + 1 : state.consentRevision !== parsed.consentRevision)) {
        throw failure("consent_changed");
      }
      // A new explicit native consent increments the distinct MCP revision.
      // Forward the original revision for an exact lost-ACK replay.
      const result = checked(authoritySchema, await this.service().authorizeMcp(await this.principal(fence), {
        ...parsed, nativeRevision: fence.native_revision!,
      }));
      if (result.epoch !== state.epoch || result.state !== "active" || !result.nativeAllowed || !result.mcpAllowed ||
        result.nativeRevision !== fence.native_revision || result.consentRevision !== parsed.consentRevision + 1) throw failure("unavailable");
      return result;
    }
    if (action === "erase") {
      const parsed = eraseArgs.parse(args);
      if (fence.state !== "hosted" || parsed.epoch !== state.epoch || fence.native_revision === null ||
        !(state.state === "active" && state.nativeAllowed && fence.native_revision === state.nativeRevision ||
          state.state === "frozen" && !state.nativeAllowed && !state.mcpAllowed)) throw failure("consent_changed");
      // The product independently checks the exact export sequence/count/hash
      // and the original revision, including idempotent frozen replay. A lost
      // erasure response never enables an old iCloud session or a new grant.
      const result = checked(authoritySchema, await this.service().erase(await this.principal(fence), { ...parsed, nativeRevision: fence.native_revision }));
      if (result.epoch !== state.epoch || result.state !== "frozen" || result.nativeAllowed || result.mcpAllowed) throw failure("unavailable");
      await this.recordState(fence, result);
      return result;
    }
    if (action === "abort" || action === "revoke") {
      const parsed = epochArgs.parse(args);
      if (parsed.epoch !== state.epoch) throw failure("consent_changed");
      // Lost acknowledgements can be recovered via status; do not re-enable a
      // revoked native grant or recreate cancelled staging.
      if (action === "abort" && state.state === "cancelled" || action === "revoke" && !state.nativeAllowed) return state;
      if ((action === "abort" && state.state !== "staging") || (action === "revoke" && state.state !== "active") ||
        !state.nativeAllowed || fence.native_revision !== state.nativeRevision) throw failure("consent_changed");
      const principal = await this.principal(fence);
      const service = this.service();
      const grant = { ...parsed, nativeRevision: fence.native_revision! };
      const result = checked(authoritySchema, action === "abort" ? await service.abort(principal, grant) : await service.revokeNative(principal, grant));
      if (result.epoch !== state.epoch || action === "abort" && result.state !== "cancelled" || action === "revoke" && result.nativeAllowed) throw failure("unavailable");
      await this.recordState(fence, result);
      return result;
    }
    const requiredState = action === "stage" || action === "activate" ? "staging" : "active";
    if (!this.canOperate(fence.subject) || state.state !== requiredState || !state.nativeAllowed || fence.native_revision !== state.nativeRevision) throw failure("consent_changed");
    const principal = await this.principal(fence), service = this.service();
    const bind = <T extends { epoch: string }>(parsed: T) => {
      if (parsed.epoch !== state.epoch) throw failure("consent_changed");
      return { ...parsed, nativeRevision: fence.native_revision! };
    };
    switch (action) {
      case "semantic": return new CalorieScreen(this.env, fence, state).respond(args);
      case "stage": return checked(recordsResult, await service.stage(principal, bind(stageArgs.parse(args))));
      case "activate": {
        const result = checked(authoritySchema, await service.activate(principal, bind(activateArgs.parse(args))));
        if (result.epoch !== state.epoch || result.state !== "active") throw failure("unavailable");
        await this.recordState(fence, result);
        return result;
      }
      case "commit": return checked(recordsResult, await service.nativeCommit(principal, bind(commitArgs.parse(args))));
      case "changes": return checked(changesResult, await service.changes(principal, bind(changesArgs.parse(args))));
    }
  }

  async mcp(fence: Fence, authorization: string, name: string, args: unknown, write: boolean, writesAvailable: boolean) {
    const state = await this.status(fence), principal = await this.principal(fence);
    if (write) z.object({ confirm: z.literal(true) }).passthrough().parse(args);
    if (name === "get_icloud_connection" || name === "get_hosted_journal_status") {
      if (name === "get_icloud_connection") z.strictObject({ checkJournal: z.boolean().optional() }).parse(args);
      else z.strictObject({}).parse(args);
      const enabled = this.canOperate(fence.subject);
      const available = enabled && state.state === "active" && state.mcpAllowed;
      return { data: {
        backend: "hosted-journal", connected: available, journalReady: available,
        state: state.state, mcpAllowed: state.mcpAllowed, writesAvailable: available && writesAvailable,
        availabilityReason: available ? null : !enabled ? "hosted_disabled" : state.state === "frozen" ? "authority_frozen" : state.state !== "active" ? "migration_pending" : "consent_changed",
        nativeAllowed: state.nativeAllowed, deviceExecution: { available: false, jobsEnabled: false, device: null },
        supportedTools: [...hostedJournalTools],
      } };
    }
    if (name === "revoke_hosted_journal_access") {
      z.strictObject({ confirm: z.literal(true) }).parse(args);
      if (state.state !== "active") throw failure("consent_changed");
      // If a prior revocation acknowledgement was lost, authoritative status
      // already confirms the revoked grant. Do not resubmit with a new revision.
      const result = state.mcpAllowed
        ? checked(authoritySchema, await this.service().revokeMcp(principal, { authorization, epoch: state.epoch, consentRevision: state.consentRevision }))
        : state;
      if (result.epoch !== state.epoch || result.mcpAllowed) throw failure("unavailable");
      return { data: { backend: "hosted-journal", mcpAllowed: false, journalReady: result.state === "active" } };
    }
    if (!hostedJournalTools.has(name)) throw failure("unsupported");
    if (!this.canOperate(fence.subject) || state.state !== "active" || !state.mcpAllowed) throw failure("consent_changed");
    if (name === "request_app_screenshot") {
      if (!write || !writesAvailable) throw failure("insufficient_scope");
      return new CalorieScreen(this.env,fence,state).exchange(authorization,args);
    }
    const parsedArgs = parseCalorieHostedAction(name,args);
    let value: unknown;
    try {
      value = await this.service().tool(principal, { authorization, epoch: state.epoch, consentRevision: state.consentRevision, tool: name, args:parsedArgs });
    } catch (error) {
      if (error instanceof CloudKitError) throw error;
      throw failure(write ? "indeterminate" : "unavailable");
    }
    const result = z.discriminatedUnion("state", [
      z.strictObject({ ok: z.literal(true), state: z.literal("read"), data: z.record(z.string(), z.json()) }),
      z.strictObject({ ok: z.literal(true), state: z.literal("applied"), data: z.record(z.string(), z.json()) }),
      z.strictObject({ ok: z.literal(false), state: z.literal("rejected"), error: z.object({ code: z.string() }).passthrough() }),
      z.strictObject({ ok: z.literal(false), state: z.literal("indeterminate"), error: z.object({ code: z.string() }).passthrough() }),
    ]).safeParse(value);
    if (!result.success || (result.data.state === "read" && write) || (result.data.state === "applied" && !write)) throw failure(write ? "indeterminate" : "unavailable");
    if (result.data.state === "indeterminate") throw failure("indeterminate");
    if (!result.data.ok) {
      const code = result.data.error.code;
      if (code === "consent_changed") {
        const setting = name.includes("workout") || name === "get_daily_metrics" || name === "list_events"
          ? "Workouts & routines"
          : ["list_reports","get_report","list_markers","get_history","compare_reports","stage_report_import","confirm_report_import","delete_report"].includes(name)
            ? "Shared lab results" : null;
        if (setting) throw new CloudKitError(code, "Check Calorie → Progress → Health → AI access → " + setting + ". Wait for pending changes to sync before retrying.");
      }
      throw failure(code);
    }
    checkCalorieHostedActionResult(name,parsedArgs,result.data.data);
    // The shared gateway limits the entire MCP response to 1 MB. Its
    // structured result is also serialized as escaped text, so bound the
    // product data sufficiently below that limit for both representations.
    if (encoder.encode(JSON.stringify(result.data.data)).byteLength > 300_000) throw failure(write ? "indeterminate" : "unavailable");
    return { data: result.data.data, state: result.data.state };
  }

  async request(path: string, input: unknown) {
    switch (path) {
      case "/icloud/hosted/enroll/start": return this.start(enrollmentStart.parse(input));
      case "/icloud/hosted/enroll/finish": return this.finish(enrollmentFinish.parse(input));
      case "/icloud/hosted/challenge": return this.challenge(challengeInput.parse(input));
      default: return this.native(purpose.parse(path.slice("/icloud/hosted/".length)), signedInput.parse(input));
    }
  }
}
