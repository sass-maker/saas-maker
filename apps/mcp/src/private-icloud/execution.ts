import { z } from "zod";
import { CloudKitError, verifyNativeAppleIdentity, type CloudKitProduct, type AppleIdentityDiagnostic, type AppleIdentityEndpoint } from "./cloudkit.js";
import { enrollFinishInput, enrollStartInput, importDeviceKey, verifySignature } from "./device.js";
import { digest, randomTicket, type ICloudSessionBindings } from "./session.js";

export interface ExecutionBindings extends ICloudSessionBindings {
  ICLOUD_QUALIFICATION_SUBJECT?: string;
  ICLOUD_QUALIFICATION_GROUPS?: string;
  ICLOUD_WRITES_ENABLED?: string;
  ICLOUD_DEVICE_EXECUTION_ENABLED?: string;
  ICLOUD_EXECUTION_IDENTITY_ENDPOINT?: string;
  ICLOUD_EXECUTION_JOBS_ENABLED?: string;
}

export interface ExecutionToolSpec {
  write: boolean;
  description: string;
  schema: z.ZodType;
  catalogueSchema?: object;
  catalogueSchemaForGroups?: (groups: ReadonlySet<string>) => object;
  /** Optional additional authorization/capability requirements for a typed action. */
  argumentQualification?: (args: unknown) => string | undefined;
  requiredCapabilities?: (args: unknown) => readonly string[];
  supports?: (args: unknown) => boolean;
  parse(args: unknown): object;
  operationKey(args: object): string | null;
  /** Product-specific fixed error codes that prove a rejected mutation did not commit. */
  retryableRejections?: readonly string[];
  validateResult(args: unknown, result: Record<string, unknown>, state: "read" | "applied" | "rejected", errorCode: string | null): void;
  qualificationGroup?: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const domain = "fleet-icloud-execution-v1";
const ticketLifetime = 10 * 60_000;
const enrollmentClaimLifetime = 60_000;
const challengeLifetime = 2 * 60_000;
const replayRetention = 60 * 60_000;
const jobLifetime = 120_000;
const heartbeatLifetime = 90_000;
const receiptRetention = 30 * 60_000;
const jobRetention = 24 * 60 * 60_000;
const maxActiveJobs = 10;
const maxRetainedJobs = 1000;
const maxJSONBytes = 12_000;
const id = enrollFinishInput.shape.deviceId;
const purpose = z.enum(["poll", "complete", "revoke"]);
type Purpose = z.infer<typeof purpose>;
export const executionChallengeInput = z.strictObject({ deviceId: id, purpose });
export const executionSignedInput = z.strictObject({
  deviceId: id, challenge: z.string().min(1).max(256),
  payload: z.string().min(2).max(32_768), signature: enrollFinishInput.shape.signature,
});
export const executionDeviceInput = z.strictObject({ deviceId: id, confirm: z.literal(true) });
export const executionJobInput = z.strictObject({ jobId: id });
const pollInput = z.strictObject({ capabilities: z.array(z.string().min(1).max(64)).max(32) });
const completeInput = z.strictObject({ jobId: id, claimId: id, resultJSON: z.unknown() });
const resultJSON = z.string().min(2).max(maxJSONBytes);
const safeError = z.string().min(1).max(64);
const outcomeInput = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("read"), resultJSON }),
  z.strictObject({ state: z.literal("applied"), resultJSON }),
  z.strictObject({ state: z.literal("rejected"), resultJSON: resultJSON.optional(), errorCode: safeError }),
  z.strictObject({ state: z.literal("indeterminate"), errorCode: safeError }),
]);
const safeErrors = new Set([
  "invalid_input", "invalid_arguments", "not_found", "conflict", "account_mismatch", "consent_changed",
  "expired", "session_state_changed", "unsaved_local_edits", "reference_missing", "record_changed",
  "protected_record", "save_failed", "execution_unconfirmed", "unavailable", "invalid_response",
  "sync_failed", "result_rejected", "device_unavailable", "cancelled", "execution_rejected",
]);

type EnrollmentAttempt = "apple_request_failed" | "apple_account_mismatch" | "qualification_disabled" | "device_persistence_failed" | "succeeded";
type EnrollmentDiagnosticRow = {
  execution_attempt_at: number | null; execution_attempt_result: EnrollmentAttempt | null;
  execution_apple_http_status: number | null; execution_apple_error: AppleIdentityDiagnostic["error"];
  execution_apple_response: AppleIdentityDiagnostic["response"] | null;
};

type Device = {
  subject: string; apple_owner: string; device_id: string; public_key: string; name: string;
  created_at: number; last_seen_at: number | null; capabilities: string;
};
type Enrollment = {
  subject: string; apple_owner: string; expires_at: number; device_id: string | null;
  public_key: string | null; name: string | null; challenge: string | null;
};
type Job = {
  job_id: string; subject: string; apple_owner: string; device_id: string; tool: string;
  args_digest: string; args_encrypted: string | null; state: string; issued_at: number; expires_at: number;
  receipt_expires_at: number; claim_id: string | null; completed_at: number | null;
  result_encrypted: string | null; completion_digest: string | null; error_code: string | null;
};

const jobFields = `job_id, subject, apple_owner, device_id, tool, args_digest, args_encrypted, state,
  issued_at, expires_at, receipt_expires_at, claim_id, completed_at, result_encrypted, completion_digest, error_code`;

function invalidDevice() { return new CloudKitError("invalid_device", "The execution device is not authorized."); }
function invalidEnrollment() { return new CloudKitError("invalid_enrollment", "Start a new execution enrollment from the MCP."); }
function busy() { return new CloudKitError("busy", "Another device execution operation is in progress."); }
function expiredJob() { return new CloudKitError("execution_job_expired", "This execution claim is no longer retained."); }
function invalidJob() { return new CloudKitError("invalid_input", "The result does not match the execution claim."); }
function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}
function parseJSON(value: string): unknown {
  try { return JSON.parse(value); }
  catch { throw new CloudKitError("invalid_input", "Check the execution JSON payload."); }
}
function jsonObject(value: string): Record<string, unknown> {
  if (encoder.encode(value).byteLength > maxJSONBytes) throw invalidJob();
  const object = parseJSON(value);
  if (!object || typeof object !== "object" || Array.isArray(object) || Object.keys(object).length === 0) throw invalidJob();
  return object as Record<string, unknown>;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}
function safeOutcomeError(outcome: z.infer<typeof outcomeInput>) {
  if (outcome.state === "read" || outcome.state === "applied") return null;
  return safeErrors.has(outcome.errorCode) ? outcome.errorCode : outcome.state === "indeterminate" ? "execution_unconfirmed" : "execution_rejected";
}

export class NativeICloudExecution {
  constructor(private readonly product: CloudKitProduct, private readonly env: ExecutionBindings,
    private readonly tools: Readonly<Record<string, ExecutionToolSpec>> = {}) {}

  get provisioned() { return this.env.ICLOUD_DEVICE_EXECUTION_ENABLED !== undefined || Boolean(this.env.ICLOUD_NATIVE_API_TOKEN); }
  private get identityEndpoint(): AppleIdentityEndpoint | undefined {
    const endpoint = this.env.ICLOUD_EXECUTION_IDENTITY_ENDPOINT ?? "caller";
    return endpoint === "caller" || endpoint === "current" ? endpoint : undefined;
  }
  canEnroll(subject: string) {
    return this.identityEndpoint !== undefined && this.env.ICLOUD_DEVICE_EXECUTION_ENABLED === "qualification" &&
      this.env.ICLOUD_QUALIFICATION_SUBJECT === subject && Boolean(this.env.ICLOUD_NATIVE_API_TOKEN &&
        this.env.ICLOUD_NATIVE_API_TOKEN !== this.env.CLOUDKIT_API_TOKEN);
  }
  canQueue(subject: string) {
    return this.canEnroll(subject) && this.env.ICLOUD_EXECUTION_JOBS_ENABLED === "qualification";
  }
  private canUseTool(subject: string, name: string) {
    if (!this.canQueue(subject) || !Object.hasOwn(this.tools, name)) return false;
    const spec = this.tools[name]!;
    const groups = new Set((this.env.ICLOUD_QUALIFICATION_GROUPS ?? "").split(",").map(group => group.trim()));
    return (!spec.qualificationGroup || groups.has(spec.qualificationGroup)) &&
      (!spec.write || this.env.ICLOUD_WRITES_ENABLED === "1" || this.env.ICLOUD_WRITES_ENABLED === "qualification");
  }
  private canUseArguments(subject: string, tool: string, args: unknown) {
    const required = this.tools[tool]?.argumentQualification?.(args);
    return this.canUseTool(subject, tool) && (!required || (this.env.ICLOUD_QUALIFICATION_GROUPS ?? "").split(",").some(group => group.trim() === required));
  }
  private requiredCapabilities(tool: string, args: unknown) {
    return this.tools[tool]?.requiredCapabilities?.(args) ?? [];
  }
  private requireEnabled(subject: string) {
    if (!this.canEnroll(subject)) throw new CloudKitError("unavailable", "Native device execution is unavailable.");
    return this.env.ICLOUD_NATIVE_API_TOKEN!;
  }

  private retryableRejectionCodes(spec: ExecutionToolSpec) {
    return spec.write ? spec.retryableRejections ?? [] : [];
  }

  async cleanup() {
    const retryable = Object.entries(this.tools).flatMap(([tool, spec]) =>
      this.retryableRejectionCodes(spec).map(errorCode => ({ tool, errorCode })));
    const db = this.env.ICLOUD_DB;
    const product = this.product.id;
    const now = Date.now();
    await db.batch([
      // Reconcile earlier terminal signed rejections while their retained
      // receipt can still distinguish no result from purged result data. The
      // exact original device and owner must remain enrolled. The job row and
      // its claim/digest are preserved; only a future new request may queue.
      db.prepare(`UPDATE icloud_execution_jobs SET operation_key=NULL WHERE product=? AND operation_key IS NOT NULL
        AND state='rejected' AND claim_id IS NOT NULL AND completion_digest IS NOT NULL AND result_encrypted IS NULL AND receipt_expires_at>?
        AND EXISTS (SELECT 1 FROM json_each(?) r WHERE json_extract(r.value,'$.tool')=icloud_execution_jobs.tool
          AND json_extract(r.value,'$.errorCode')=icloud_execution_jobs.error_code)
        AND EXISTS (SELECT 1 FROM icloud_execution_devices d JOIN icloud_sessions s ON s.product=d.product AND s.subject=d.subject AND s.apple_owner=d.apple_owner
          WHERE d.product=icloud_execution_jobs.product AND d.subject=icloud_execution_jobs.subject AND d.apple_owner=icloud_execution_jobs.apple_owner
            AND d.device_id=icloud_execution_jobs.device_id)`).bind(product, now, JSON.stringify(retryable)),
      db.prepare("UPDATE icloud_execution_jobs SET state = 'rejected', error_code = 'expired', completed_at = ?, args_encrypted = NULL, operation_key = NULL WHERE product = ? AND state = 'queued' AND expires_at <= ?").bind(now, product, now),
      db.prepare("UPDATE icloud_execution_jobs SET state = 'indeterminate', error_code = 'execution_unconfirmed', completed_at = ? WHERE product = ? AND state = 'claimed' AND expires_at <= ?").bind(now, product, now),
      db.prepare("UPDATE icloud_execution_jobs SET args_encrypted = NULL, result_encrypted = NULL WHERE product = ? AND receipt_expires_at <= ? AND (args_encrypted IS NOT NULL OR result_encrypted IS NOT NULL)").bind(product, now),
      db.prepare("DELETE FROM icloud_execution_jobs WHERE product = ? AND delete_at <= ?").bind(product, now),
      db.prepare("DELETE FROM icloud_execution_replays WHERE product = ? AND expires_at <= ?").bind(product, now - replayRetention),
      db.prepare("DELETE FROM icloud_execution_enrollments WHERE product = ? AND expires_at <= ? AND (claim_id IS NULL OR claim_until <= ?)").bind(product, now, now),
    ]);
  }

  async begin(subject: string) {
    this.requireEnabled(subject);
    await this.cleanup();
    const db = this.env.ICLOUD_DB;
    const ticket = randomTicket();
    const now = Date.now();
    const expiresAt = now + ticketLifetime;
    const created = await db.prepare(`INSERT INTO icloud_execution_enrollments (product, subject, apple_owner, ticket_hash, expires_at)
      SELECT product, subject, apple_owner, ?, ? FROM icloud_sessions s WHERE product = ? AND subject = ?
        AND NOT EXISTS (SELECT 1 FROM icloud_execution_devices d WHERE d.product = s.product AND d.subject = s.subject)
      ON CONFLICT(product, subject) DO UPDATE SET apple_owner = excluded.apple_owner, ticket_hash = excluded.ticket_hash,
        expires_at = excluded.expires_at, device_id = NULL, public_key = NULL, name = NULL, challenge = NULL, claim_id = NULL, claim_until = NULL
      WHERE icloud_execution_enrollments.claim_id IS NULL OR icloud_execution_enrollments.claim_until <= ?`)
      .bind(await digest(ticket), expiresAt, this.product.id, subject, now).run();
    if (created.meta.changes !== 1) {
      if (await this.deviceForSubject(subject)) throw new CloudKitError("device_limit", "Revoke the existing execution device before enrolling another.");
      if (await db.prepare("SELECT 1 FROM icloud_sessions WHERE product = ? AND subject = ?").bind(this.product.id, subject).first()) throw busy();
      throw new CloudKitError("reconnect_required", "Pair your Apple Account before enrolling an execution device.");
    }
    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  private async enrollment(ticketHash: string, now: number) {
    return this.env.ICLOUD_DB.prepare(`SELECT e.subject,e.apple_owner,e.expires_at,e.device_id,e.public_key,e.name,e.challenge
      FROM icloud_execution_enrollments e JOIN icloud_sessions s ON s.product=e.product AND s.subject=e.subject AND s.apple_owner=e.apple_owner
      WHERE e.product=? AND e.ticket_hash=? AND e.expires_at>? AND e.claim_id IS NULL`)
      .bind(this.product.id, ticketHash, now).first<Enrollment>();
  }

  async start(input: z.infer<typeof enrollStartInput>) {
    await importDeviceKey(input.publicKey);
    const ticketHash = await digest(input.ticket);
    const now = Date.now();
    const before = await this.enrollment(ticketHash, now);
    if (!before) throw invalidEnrollment();
    const apiToken = this.requireEnabled(before.subject);
    if (!before.public_key) {
      await this.env.ICLOUD_DB.prepare(`UPDATE icloud_execution_enrollments SET device_id=?,public_key=?,name=?,challenge=?
        WHERE product=? AND ticket_hash=? AND expires_at>? AND public_key IS NULL AND claim_id IS NULL`)
        .bind(randomTicket(), input.publicKey, input.name, randomTicket(), this.product.id, ticketHash, now).run();
    }
    const row = await this.enrollment(ticketHash, Date.now());
    if (!row?.device_id || !row.challenge || row.public_key !== input.publicKey || row.name !== input.name) throw invalidEnrollment();
    this.requireEnabled(row.subject);
    const serverNow = Date.now();
    if (row.expires_at <= serverNow) throw invalidEnrollment();
    return { deviceId: row.device_id, challenge: row.challenge, expiresAt: new Date(row.expires_at).toISOString(), serverNow: new Date(serverNow).toISOString(), apiToken };
  }

  async finish(input: z.infer<typeof enrollFinishInput>) {
    const db = this.env.ICLOUD_DB, ticketHash = await digest(input.ticket);
    const row = await this.enrollment(ticketHash, Date.now());
    if (!row?.public_key || !row.name || row.device_id !== input.deviceId || row.challenge !== input.challenge) throw invalidEnrollment();
    const apiToken = this.requireEnabled(row.subject), endpoint = this.identityEndpoint!;
    await verifySignature(this.product, row.public_key, "enroll", input.deviceId, input.challenge, input.webToken, input.signature, domain);
    const now = Date.now(), claim = randomTicket();
    const match = [this.product.id, row.subject, row.apple_owner, ticketHash, input.deviceId, input.challenge] as const;
    const claimed = await db.prepare(`UPDATE icloud_execution_enrollments SET claim_id=?,claim_until=?
      WHERE product=? AND subject=? AND apple_owner=? AND ticket_hash=? AND device_id=? AND challenge=? AND expires_at>? AND claim_id IS NULL`)
      .bind(claim, now + enrollmentClaimLifetime, ...match, now).run();
    if (claimed.meta.changes !== 1) throw invalidEnrollment();
    let diagnostic: AppleIdentityDiagnostic | undefined;
    let attempt: EnrollmentAttempt = "apple_request_failed", finalized = false;
    const recordAttempt = (result: EnrollmentAttempt, at = Date.now()) => db.prepare(`UPDATE icloud_sessions SET execution_attempt_at=?,
      execution_attempt_result=CASE WHEN ?='succeeded' AND NOT EXISTS (SELECT 1 FROM icloud_execution_devices d
        WHERE d.product=icloud_sessions.product AND d.subject=icloud_sessions.subject AND d.apple_owner=icloud_sessions.apple_owner AND d.device_id=? AND d.public_key=? AND d.created_at=?)
        THEN 'device_persistence_failed' ELSE ? END,
      execution_apple_http_status=?, execution_apple_error=?, execution_apple_response=?
      WHERE product=? AND subject=? AND apple_owner=? AND EXISTS (SELECT 1 FROM icloud_execution_enrollments e
        WHERE e.product=icloud_sessions.product AND e.subject=icloud_sessions.subject AND e.apple_owner=icloud_sessions.apple_owner AND e.claim_id=?)`)
      .bind(at, result, input.deviceId, row.public_key, at, result, diagnostic?.status ?? null, diagnostic?.error ?? null, diagnostic?.response ?? null,
        this.product.id, row.subject, row.apple_owner, claim);
    const deleteClaim = () => db.prepare("DELETE FROM icloud_execution_enrollments WHERE product=? AND subject=? AND claim_id=?")
      .bind(this.product.id, row.subject, claim);
    try {
      const appleOwner = await verifyNativeAppleIdentity(this.product, apiToken, input.webToken, endpoint, observed => { diagnostic = observed; });
      if (appleOwner !== row.apple_owner) {
        attempt = "apple_account_mismatch";
        throw new CloudKitError("account_mismatch", "Use the Apple Account previously connected to this MCP.");
      }
      attempt = "qualification_disabled";
      this.requireEnabled(row.subject);
      attempt = "device_persistence_failed";
      const completedAt = Date.now();
      const [inserted] = await db.batch([
        db.prepare(`INSERT INTO icloud_execution_devices (product,subject,apple_owner,device_id,public_key,name,created_at)
          SELECT e.product,e.subject,e.apple_owner,e.device_id,e.public_key,e.name,?
          FROM icloud_execution_enrollments e JOIN icloud_sessions s ON s.product=e.product AND s.subject=e.subject AND s.apple_owner=e.apple_owner
          WHERE e.product=? AND e.subject=? AND e.apple_owner=? AND e.ticket_hash=? AND e.device_id=? AND e.challenge=? AND e.claim_id=? AND e.claim_until>?
          ON CONFLICT DO NOTHING`).bind(completedAt, ...match, claim, completedAt),
        recordAttempt("succeeded", completedAt), deleteClaim(),
      ]);
      finalized = true;
      if (inserted?.meta.changes !== 1) throw invalidEnrollment();
      return { deviceId: input.deviceId, renewedAt: new Date(completedAt).toISOString() };
    } finally {
      if (!finalized) {
        // Bounded diagnostics are best effort on a failed attempt. Preserve
        // the original proof error and clear the claimed ticket independently.
        try { await recordAttempt(attempt).run(); } catch { /* Diagnostic persistence is best effort. */ }
        try { await deleteClaim().run(); } catch { /* A remaining claim expires safely. */ }
      }
    }
  }

  private async deviceForSubject(subject: string) {
    return this.env.ICLOUD_DB.prepare(`SELECT d.subject,d.apple_owner,d.device_id,d.public_key,d.name,d.created_at,d.last_seen_at,d.capabilities
      FROM icloud_execution_devices d JOIN icloud_sessions s ON s.product=d.product AND s.subject=d.subject AND s.apple_owner=d.apple_owner
      WHERE d.product=? AND d.subject=?`).bind(this.product.id, subject).first<Device>();
  }
  private async device(deviceId: string, checkPending = false) {
    const row = await this.env.ICLOUD_DB.prepare(`SELECT d.subject,d.apple_owner,d.device_id,d.public_key,d.name,d.created_at,d.last_seen_at,d.capabilities
      FROM icloud_execution_devices d JOIN icloud_sessions s ON s.product=d.product AND s.subject=d.subject AND s.apple_owner=d.apple_owner
      WHERE d.product=? AND d.device_id=?`).bind(this.product.id, deviceId).first<Device>();
    if (!row && checkPending && await this.env.ICLOUD_DB.prepare(`SELECT 1 FROM icloud_execution_enrollments e
      JOIN icloud_sessions s ON s.product=e.product AND s.subject=e.subject AND s.apple_owner=e.apple_owner
      WHERE e.product=? AND e.device_id=? AND (e.expires_at>? OR e.claim_until>?)`)
      .bind(this.product.id, deviceId, Date.now(), Date.now()).first()) throw busy();
    if (!row) throw invalidDevice();
    return row;
  }
  private visibleDevice(device: Device) {
    return { deviceId: device.device_id, name: device.name, createdAt: new Date(device.created_at).toISOString(),
      lastSeenAt: device.last_seen_at === null ? null : new Date(device.last_seen_at).toISOString(),
      online: device.last_seen_at !== null && device.last_seen_at >= Date.now() - heartbeatLifetime,
      capabilities: pollInput.shape.capabilities.parse(parseJSON(device.capabilities)) };
  }
  async list(subject: string) {
    const device = await this.deviceForSubject(subject);
    return { items: device ? [this.visibleDevice(device)] : [] };
  }
  async status(subject: string) {
    const device = await this.deviceForSubject(subject);
    const attempt = await this.env.ICLOUD_DB.prepare(`SELECT execution_attempt_at,execution_attempt_result,execution_apple_http_status,
      execution_apple_error,execution_apple_response FROM icloud_sessions WHERE product=? AND subject=?`)
      .bind(this.product.id, subject).first<EnrollmentDiagnosticRow>();
    return { available: this.canEnroll(subject), jobsEnabled: this.canQueue(subject), identityEndpoint: this.identityEndpoint ?? null, device: device ? this.visibleDevice(device) : null,
      ...(attempt?.execution_attempt_at != null ? { lastEnrollmentAttempt: {
        at: new Date(attempt.execution_attempt_at).toISOString(), result: attempt.execution_attempt_result,
        appleHttpStatus: attempt.execution_apple_http_status, appleError: attempt.execution_apple_error,
        appleResponse: attempt.execution_apple_response,
      } } : {}),
    };
  }
  async revoke(subject: string, deviceId: string) {
    const db = this.env.ICLOUD_DB;
    const [removed] = await db.batch([
      db.prepare("DELETE FROM icloud_execution_devices WHERE product=? AND subject=? AND device_id=?").bind(this.product.id, subject, deviceId),
      db.prepare(`UPDATE icloud_execution_jobs SET state=CASE state WHEN 'queued' THEN 'rejected' WHEN 'claimed' THEN 'indeterminate' ELSE state END,
        error_code=CASE state WHEN 'queued' THEN 'consent_changed' WHEN 'claimed' THEN 'execution_unconfirmed' ELSE error_code END,
        completed_at=COALESCE(completed_at,?),args_encrypted=NULL,result_encrypted=NULL,
        operation_key=CASE WHEN state='queued' THEN NULL ELSE operation_key END WHERE product=? AND subject=? AND device_id=?`)
        .bind(Date.now(), this.product.id, subject, deviceId),
    ]);
    // The exact device deletion cascades signed replay rows. D1 includes
    // those rows in its change count, so any positive count confirms removal.
    return { revoked: Boolean(removed?.meta.changes) };
  }

  private async challengeKey() {
    return crypto.subtle.importKey("raw", encoder.encode(this.env.ICLOUD_SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  }
  private async keyedDigest(value: string, purpose: "args" | "operation" | "receipt", subject: string) {
    return hex(new Uint8Array(await crypto.subtle.sign("HMAC", await this.challengeKey(),
      encoder.encode(`icloud-execution-digest-v1\n${this.product.id}\n${this.product.container}\n${subject}\n${purpose}\n${value}`))));
  }
  private challengeData(deviceId: string, action: Purpose, expiresAt: number, nonce: string) {
    return encoder.encode(`icloud-execution-challenge-v1:${this.product.id}:${this.product.container}:${deviceId}:${action}:${expiresAt}:${nonce}`);
  }
  async challenge(input: z.infer<typeof executionChallengeInput>) {
    const device = await this.device(input.deviceId, true);
    if (input.purpose === "poll") this.requireEnabled(device.subject);
    const serverNow = Date.now(), expiresAt = serverNow + challengeLifetime, nonce = randomTicket();
    const mac = await crypto.subtle.sign("HMAC", await this.challengeKey(), this.challengeData(input.deviceId, input.purpose, expiresAt, nonce));
    return { challenge: `v1.${expiresAt}.${nonce}.${hex(new Uint8Array(mac))}`, expiresAt: new Date(expiresAt).toISOString(), serverNow: new Date(serverNow).toISOString() };
  }
  private async authenticate(input: z.infer<typeof executionSignedInput>, action: Purpose) {
    const device = await this.device(input.deviceId);
    if (action === "poll") this.requireEnabled(device.subject);
    const parts = /^v1\.(\d{13})\.([a-f0-9]{64})\.([a-f0-9]{64})$/u.exec(input.challenge);
    if (!parts?.[1] || !parts[2] || !parts[3]) throw invalidDevice();
    const expiresAt = Number(parts[1]), nonce = parts[2], now = Date.now();
    const mac = Uint8Array.from(parts[3].match(/../gu) ?? [], byte => Number.parseInt(byte, 16));
    if (expiresAt <= now || expiresAt > now + challengeLifetime || !await crypto.subtle.verify("HMAC", await this.challengeKey(), mac,
      this.challengeData(input.deviceId, action, expiresAt, nonce))) throw invalidDevice();
    await verifySignature(this.product, device.public_key, action, input.deviceId, input.challenge, input.payload, input.signature, domain);
    return { device, expiresAt };
  }
  private async consume(input: z.infer<typeof executionSignedInput>, device: Device, expiresAt: number) {
    const challengeHash = await digest(input.challenge);
    if (expiresAt <= Date.now()) throw invalidDevice();
    const inserted = await this.env.ICLOUD_DB.prepare(`INSERT INTO icloud_execution_replays (product,device_id,challenge_hash,expires_at)
      SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM icloud_execution_devices d JOIN icloud_sessions s ON s.product=d.product AND s.subject=d.subject AND s.apple_owner=d.apple_owner
        WHERE d.product=? AND d.device_id=? AND d.subject=? AND d.apple_owner=?)
      ON CONFLICT DO NOTHING`).bind(this.product.id, device.device_id, challengeHash, expiresAt,
        this.product.id, device.device_id, device.subject, device.apple_owner).run();
    if (inserted.meta.changes !== 1) throw invalidDevice();
  }

  private async encryptionKey() {
    const source = await crypto.subtle.importKey("raw", encoder.encode(this.env.ICLOUD_SESSION_SECRET), "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: encoder.encode(`fleet-icloud-execution:${this.product.id}:${this.product.container}`),
      info: encoder.encode("fleet-icloud-execution-payload-v1") }, source, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  private payloadContext(subject: string, deviceId: string, jobId: string, purpose: "args" | "result") {
    return encoder.encode(`${domain}\n${this.product.id}\n${subject}\n${deviceId}\n${jobId}\n${purpose}`);
  }
  private async encryptPayload(value: string, subject: string, deviceId: string, jobId: string, purpose: "args" | "result") {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: this.payloadContext(subject, deviceId, jobId, purpose) },
      await this.encryptionKey(), encoder.encode(value));
    return JSON.stringify([Array.from(iv), Array.from(new Uint8Array(encrypted))]);
  }
  private async decryptPayload(value: string, job: Job, purpose: "args" | "result") {
    const [iv, encrypted] = JSON.parse(value) as [number[], number[]];
    return decoder.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(iv),
      additionalData: this.payloadContext(job.subject, job.device_id, job.job_id, purpose) }, await this.encryptionKey(), new Uint8Array(encrypted)));
  }

  async poll(input: z.infer<typeof executionSignedInput>) {
    const { device, expiresAt } = await this.authenticate(input, "poll");
    const payload = pollInput.parse(parseJSON(input.payload));
    const capabilities = [...new Set(payload.capabilities)].sort();
    if (capabilities.some(tool => !Object.hasOwn(this.tools, tool))) throw invalidJob();
    await this.consume(input, device, expiresAt);
    await this.cleanup();
    const db = this.env.ICLOUD_DB, now = Date.now();
    const seen = await db.prepare("UPDATE icloud_execution_devices SET last_seen_at=?,capabilities=? WHERE product=? AND device_id=? AND subject=? AND apple_owner=?")
      .bind(now, JSON.stringify(capabilities), this.product.id, device.device_id, device.subject, device.apple_owner).run();
    if (seen.meta.changes !== 1) throw invalidDevice();
    const serverNow = new Date(now).toISOString();
    const eligible = capabilities.filter(tool => this.canUseTool(device.subject, tool));
    if (!eligible.length) return { serverNow, job: null };
    const claimId = randomTicket();
    const job = await db.prepare(`UPDATE icloud_execution_jobs SET state='claimed',claim_id=?,claimed_at=?
      WHERE product=? AND device_id=? AND subject=? AND apple_owner=? AND state='queued' AND expires_at>?
      AND job_id=(SELECT job_id FROM icloud_execution_jobs WHERE product=? AND device_id=? AND subject=? AND state='queued' AND expires_at>?
        AND tool IN (SELECT value FROM json_each(?)) ORDER BY issued_at,job_id LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM icloud_execution_jobs WHERE product=? AND device_id=? AND state='claimed' AND expires_at>?)
      AND EXISTS (SELECT 1 FROM icloud_execution_devices WHERE product=? AND device_id=? AND subject=? AND apple_owner=?)
      RETURNING ${jobFields}`).bind(claimId, now, this.product.id, device.device_id, device.subject, device.apple_owner, now,
        this.product.id, device.device_id, device.subject, now, JSON.stringify(eligible),
        this.product.id, device.device_id, now, this.product.id, device.device_id, device.subject, device.apple_owner).first<Job>();
    if (!job) return { serverNow, job: null };
    let argsJSON: string;
    try {
      if (!job.args_encrypted) throw invalidJob();
      argsJSON = await this.decryptPayload(job.args_encrypted, job, "args");
      if (await this.keyedDigest(argsJSON, "args", job.subject) !== job.args_digest) throw invalidJob();
    } catch {
      await db.prepare("UPDATE icloud_execution_jobs SET state='rejected',error_code='invalid_response',completed_at=?,args_encrypted=NULL WHERE product=? AND job_id=? AND claim_id=? AND state='claimed'")
        .bind(Date.now(), this.product.id, job.job_id, claimId).run();
      throw new CloudKitError("unavailable", "The encrypted execution request could not be read.");
    }
    let compatible = false;
    try {
      const args = parseJSON(argsJSON);
      compatible = this.canUseArguments(device.subject, job.tool, args) &&
        this.requiredCapabilities(job.tool, args).every(required => capabilities.includes(required));
    } catch {
      // Old or incompatible typed arguments have not been dispatched.
      compatible = false;
    }
    if (!compatible) {
      // The internally reserved claim has never been delivered. Reject it
      // definitively; a later explicit request may target a compatible device.
      await db.prepare("UPDATE icloud_execution_jobs SET state='rejected',error_code='device_unavailable',completed_at=?,args_encrypted=NULL,operation_key=NULL WHERE product=? AND job_id=? AND claim_id=? AND state='claimed'")
        .bind(Date.now(), this.product.id, job.job_id, claimId).run();
      return { serverNow, job: null };
    }
    return { serverNow, job: { jobId: job.job_id, claimId, tool: job.tool, argsJSON, expiresAt: new Date(job.expires_at).toISOString() } };
  }

  async complete(input: z.infer<typeof executionSignedInput>) {
    const { device, expiresAt } = await this.authenticate(input, "complete");
    const payload = completeInput.parse(parseJSON(input.payload));
    await this.consume(input, device, expiresAt);
    const db = this.env.ICLOUD_DB;
    const job = await db.prepare(`SELECT ${jobFields} FROM icloud_execution_jobs WHERE product=? AND job_id=? AND device_id=? AND subject=? AND apple_owner=?`)
      .bind(this.product.id, payload.jobId, device.device_id, device.subject, device.apple_owner).first<Job>();
    if (!job || job.receipt_expires_at <= Date.now()) throw expiredJob();
    if (job.claim_id !== payload.claimId) throw invalidJob();
    const completionDigest = typeof payload.resultJSON === "string" ? await this.keyedDigest(payload.resultJSON, "receipt", job.subject) : null;
    if (job.completion_digest) {
      if (job.completion_digest !== completionDigest) throw invalidJob();
      return { accepted: true };
    }
    const spec = this.tools[job.tool];
    let outcome: z.infer<typeof outcomeInput>, result: Record<string, unknown> | null;
    try {
      if (typeof payload.resultJSON !== "string" || !completionDigest) throw invalidJob();
      outcome = outcomeInput.parse(parseJSON(payload.resultJSON));
      result = "resultJSON" in outcome && outcome.resultJSON !== undefined ? jsonObject(outcome.resultJSON) : null;
      if (!spec || (outcome.state === "read" && spec.write) || (outcome.state === "applied" && !spec.write)) throw invalidJob();
      if (result && outcome.state !== "indeterminate") {
        if (!job.args_encrypted) throw invalidJob();
        const originalArgs = parseJSON(await this.decryptPayload(job.args_encrypted, job, "args"));
        spec.validateResult(originalArgs, result, outcome.state, safeOutcomeError(outcome));
      }
    } catch {
      throw new CloudKitError("execution_result_rejected", "The native receipt did not match this execution claim. Report it as indeterminate.");
    }
    const releaseOperation = outcome.state === "rejected" && result === null && spec !== undefined &&
      this.retryableRejectionCodes(spec).includes(outcome.errorCode);
    const resultCiphertext = result ? await this.encryptPayload(JSON.stringify(result), job.subject, job.device_id, job.job_id, "result") : null;
    const completedAt = Date.now();
    const updated = await db.prepare(`UPDATE icloud_execution_jobs SET state=?,error_code=?,result_encrypted=?,completion_digest=?,completed_at=?,args_encrypted=NULL,
      operation_key=CASE WHEN ?=1 THEN NULL ELSE operation_key END
      WHERE product=? AND job_id=? AND device_id=? AND subject=? AND apple_owner=? AND claim_id=? AND completion_digest IS NULL
        AND state IN ('claimed','indeterminate') AND receipt_expires_at>?
        AND EXISTS (SELECT 1 FROM icloud_execution_devices d WHERE d.product=icloud_execution_jobs.product AND d.device_id=icloud_execution_jobs.device_id AND d.subject=icloud_execution_jobs.subject AND d.apple_owner=icloud_execution_jobs.apple_owner)`)
      .bind(outcome.state, safeOutcomeError(outcome), resultCiphertext, completionDigest, completedAt, releaseOperation ? 1 : 0,
        this.product.id, job.job_id, device.device_id, device.subject, device.apple_owner, payload.claimId, completedAt).run();
    if (updated.meta.changes !== 1) {
      const saved = await db.prepare("SELECT completion_digest,receipt_expires_at FROM icloud_execution_jobs WHERE product=? AND job_id=? AND device_id=? AND claim_id=?")
        .bind(this.product.id, job.job_id, device.device_id, payload.claimId).first<{ completion_digest: string | null; receipt_expires_at: number }>();
      if (!saved || saved.receipt_expires_at <= Date.now()) throw expiredJob();
      if (saved.completion_digest !== completionDigest) throw invalidJob();
    }
    return { accepted: true };
  }
  async selfRevoke(input: z.infer<typeof executionSignedInput>) {
    const { device, expiresAt } = await this.authenticate(input, "revoke");
    z.strictObject({}).parse(parseJSON(input.payload));
    await this.consume(input, device, expiresAt);
    const result = await this.revoke(device.subject, device.device_id);
    if (!result.revoked) throw invalidDevice();
    return result;
  }

  private async jobStatus(job: Job) {
    let result: Record<string, unknown> | null = null;
    if (job.result_encrypted && job.receipt_expires_at > Date.now()) {
      try { result = jsonObject(await this.decryptPayload(job.result_encrypted, job, "result")); }
      catch { throw new CloudKitError("unavailable", "The encrypted execution receipt could not be read."); }
    }
    return { jobId: job.job_id, tool: job.tool, state: job.state, issuedAt: new Date(job.issued_at).toISOString(),
      expiresAt: new Date(job.expires_at).toISOString(), completedAt: job.completed_at === null ? null : new Date(job.completed_at).toISOString(),
      errorCode: job.error_code, result };
  }
  async getJob(subject: string, jobId: string) {
    await this.cleanup();
    const job = await this.env.ICLOUD_DB.prepare(`SELECT ${jobFields} FROM icloud_execution_jobs WHERE product=? AND subject=? AND job_id=?`)
      .bind(this.product.id, subject, jobId).first<Job>();
    if (!job) throw new CloudKitError("not_found", "The execution job was not found.");
    return this.jobStatus(job);
  }
  private async existing(subject: string, operationKey: string | null, argsDigest: string) {
    if (!operationKey) return null;
    const job = await this.env.ICLOUD_DB.prepare(`SELECT ${jobFields} FROM icloud_execution_jobs WHERE product=? AND subject=? AND operation_key=?`)
      .bind(this.product.id, subject, operationKey).first<Job>();
    if (job && job.args_digest !== argsDigest) throw new CloudKitError("conflict", "This operation is already queued with different arguments.");
    return job;
  }
  private async directAvailable(subject: string) {
    const row = await this.env.ICLOUD_DB.prepare("SELECT encrypted_token IS NOT NULL AS has_token,lease_id,lease_until FROM icloud_sessions WHERE product=? AND subject=?")
      .bind(this.product.id, subject).first<{ has_token: number; lease_id: string | null; lease_until: number }>();
    return Boolean(row?.has_token || (row?.lease_id && row.lease_until > Date.now()));
  }

  /** For a fallback, null means the browser operation has not been dispatched
   * and may proceed directly. A recorded mutation is always deduplicated first. */
  async enqueue(subject: string, tool: string, args: object, operationKey: string | null, requireDisconnected: boolean) {
    if (!this.canUseArguments(subject, tool, args)) {
      if (requireDisconnected) return null;
      throw new CloudKitError("unavailable", "Native device execution is unavailable.");
    }
    const argsJSON = JSON.stringify(canonical(args));
    if (encoder.encode(argsJSON).byteLength > maxJSONBytes) throw invalidJob();
    const argsDigest = await this.keyedDigest(argsJSON, "args", subject);
    const key = operationKey === null ? null : await this.keyedDigest(`${tool}\n${operationKey}`, "operation", subject);
    await this.cleanup();
    const prior = await this.existing(subject, key, argsDigest);
    if (prior) return this.jobStatus(prior);
    if (requireDisconnected && await this.directAvailable(subject)) return null;
    const device = await this.deviceForSubject(subject), now = Date.now();
    const required = [tool, ...this.requiredCapabilities(tool, args)];
    if (!device || device.last_seen_at === null || device.last_seen_at < now - heartbeatLifetime ||
      !required.every(capability => this.visibleDevice(device).capabilities.includes(capability))) {
      throw new CloudKitError("device_unavailable", "Open the opted-in native app, or reconnect iCloud in your browser.");
    }
    const jobId = randomTicket(), expiresAt = now + jobLifetime;
    const ciphertext = await this.encryptPayload(argsJSON, subject, device.device_id, jobId, "args");
    const db = this.env.ICLOUD_DB;
    const added = await db.prepare(`INSERT INTO icloud_execution_jobs (product,subject,apple_owner,device_id,job_id,tool,operation_key,args_digest,args_encrypted,state,issued_at,expires_at,receipt_expires_at,delete_at)
      SELECT d.product,d.subject,d.apple_owner,d.device_id,?,?,?,?,?,'queued',?,?,?,? FROM icloud_execution_devices d
      JOIN icloud_sessions s ON s.product=d.product AND s.subject=d.subject AND s.apple_owner=d.apple_owner
      WHERE d.product=? AND d.subject=? AND d.device_id=? AND d.last_seen_at>=?
        AND NOT EXISTS (SELECT 1 FROM json_each(?) required WHERE NOT EXISTS
          (SELECT 1 FROM json_each(d.capabilities) advertised WHERE advertised.value=required.value))
        AND (?=0 OR (s.encrypted_token IS NULL AND (s.lease_id IS NULL OR s.lease_until<=?)))
        AND (SELECT COUNT(*) FROM icloud_execution_jobs j WHERE j.product=d.product AND j.subject=d.subject AND j.state IN ('queued','claimed'))<?
        AND (SELECT COUNT(*) FROM icloud_execution_jobs j WHERE j.product=d.product AND j.subject=d.subject)<?
      ON CONFLICT DO NOTHING`).bind(jobId, tool, key, argsDigest, ciphertext, now, expiresAt, expiresAt + receiptRetention, expiresAt + jobRetention,
        this.product.id, subject, device.device_id, now - heartbeatLifetime, JSON.stringify(required), requireDisconnected ? 1 : 0, Date.now(), maxActiveJobs, maxRetainedJobs).run();
    if (added.meta.changes !== 1) {
      const concurrent = await this.existing(subject, key, argsDigest);
      if (concurrent) return this.jobStatus(concurrent);
      if (requireDisconnected && await this.directAvailable(subject)) return null;
      throw busy();
    }
    return this.getJob(subject, jobId);
  }
}
