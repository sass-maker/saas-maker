import { z } from "zod";
import { CloudKitClient, CloudKitError, type AppleRequestDiagnostic, type CloudKitProduct } from "./cloudkit.js";
import { digest, encrypt, leaseLifetime, randomTicket, type ICloudSessionBindings } from "./session.js";

export interface NativeICloudBindings extends ICloudSessionBindings {
  ICLOUD_DEVICE_RENEWAL_ENABLED?: string;
  ICLOUD_QUALIFICATION_SUBJECT?: string;
}

const maxDevices = 10;
const enrollmentLifetime = 10 * 60_000;
const challengeLifetime = 5 * 60_000;
const replayRetention = 60 * 60_000;
const privateAccessAllowed = "native_browser_required_at IS NULL";
// Only an expired prior lease is reclaimable. Its old credential may have
// been consumed by an interrupted journal operation, so discard it before
// attempting renewal. A failed renewal of an idle, valid session keeps its
// previous credential.
const claimLeaseFields = `encrypted_token = CASE WHEN lease_id IS NOT NULL THEN NULL ELSE encrypted_token END,
  disconnected_at = CASE WHEN lease_id IS NOT NULL AND encrypted_token IS NOT NULL THEN lease_until ELSE disconnected_at END,
  disconnect_reason = CASE WHEN lease_id IS NOT NULL AND encrypted_token IS NOT NULL THEN 'request_interrupted' ELSE disconnect_reason END,
  lease_id = ?, lease_until = ?`;
const encoder = new TextEncoder();
const id = z.string().regex(/^[a-f0-9]{64}$/u);
const publicKey = z.string().regex(/^[A-Za-z0-9_-]{87}$/u);
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/u);
const challenge = z.string().min(1).max(256);
const webToken = z.string().min(1).max(8192);
const name = z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/u);

export const enrollStartInput = z.strictObject({ ticket: id, publicKey, name });
export const enrollFinishInput = z.strictObject({ ticket: id, deviceId: id, challenge: id, webToken, signature });
export const challengeInput = z.strictObject({ deviceId: id, purpose: z.enum(["renew", "revoke"]) });
export const renewInput = z.strictObject({ deviceId: id, challenge, webToken, signature });
export const revokeInput = z.strictObject({ deviceId: id, challenge, signature });
export const revokeDeviceInput = z.strictObject({ deviceId: id, confirm: z.literal(true) });

type Enrollment = {
  subject: string;
  apple_owner: string;
  expires_at: number;
  device_id: string | null;
  public_key: string | null;
  name: string | null;
  challenge: string | null;
};

type Device = {
  subject: string;
  apple_owner: string;
  public_key: string;
  device_id: string;
};

type NativeAttempt = {
  result: "apple_request_failed" | "apple_account_mismatch" | "apple_rotation_missing" |
    "credential_encryption_failed" | "credential_persistence_failed" | "succeeded";
  apple?: AppleRequestDiagnostic;
};
const attemptFields = "native_attempt_at = ?, native_attempt_result = ?, native_apple_http_status = ?, native_apple_error = ?, native_apple_response = ?";

function attemptValues(at: number, attempt: NativeAttempt, succeeded = false) {
  return [at, succeeded ? "succeeded" : attempt.result, attempt.apple?.status ?? null,
    attempt.apple?.error ?? null, attempt.apple?.response ?? null] as const;
}

function invalidEnrollment() {
  return new CloudKitError("invalid_enrollment", "Start a new device enrollment from the MCP.");
}

function invalidDevice() {
  return new CloudKitError("invalid_device", "The device is not authorized. Enroll it again from the MCP.");
}

function browserPairingRequired() {
  return new CloudKitError("browser_pairing_required",
    "Apple rejected device-issued private database authorization for this connection. Use connect_icloud to authorize the same Apple Account in your browser.");
}

function busy() {
  return new CloudKitError("busy", "Another iCloud operation is running. Wait and retry.");
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function base64url(value: string, size: number) {
  try {
    const decoded = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - value.length % 4) % 4)), byte => byte.charCodeAt(0));
    const canonical = btoa(String.fromCharCode(...decoded)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
    if (decoded.length !== size || canonical !== value) throw invalidDevice();
    return decoded;
  } catch {
    throw invalidDevice();
  }
}

export async function importDeviceKey(value: string) {
  const raw = base64url(value, 65);
  if (raw[0] !== 4) throw invalidDevice();
  try {
    return await crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  } catch {
    throw invalidDevice();
  }
}

export async function verifySignature(product: CloudKitProduct, key: string, purpose: "enroll" | "renew" | "revoke" | "poll" | "complete" | "status" | "stage" | "activate" | "commit" | "changes" | "abort" | "erase" | "authorize-mcp" | "semantic",
  deviceId: string, nonce: string, token: string, signed: string,
  domain: "fleet-icloud-device-v1" | "fleet-icloud-execution-v1" | "fleet-icloud-hosted-v1" = "fleet-icloud-device-v1") {
  const payload = encoder.encode(`${domain}\n${product.id}\n${purpose}\n${deviceId}\n${nonce}\n${await digest(token)}`);
  const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" },
    await importDeviceKey(key), base64url(signed, 64), payload);
  if (!valid) throw invalidDevice();
}

export class NativeICloudDevices {
  constructor(private readonly product: CloudKitProduct, private readonly env: NativeICloudBindings) {}

  get provisioned() {
    return this.env.ICLOUD_DEVICE_RENEWAL_ENABLED !== undefined || Boolean(this.env.ICLOUD_NATIVE_API_TOKEN);
  }

  canEnroll(subject: string) {
    const mode = this.env.ICLOUD_DEVICE_RENEWAL_ENABLED;
    return Boolean(this.env.ICLOUD_NATIVE_API_TOKEN && this.env.ICLOUD_NATIVE_API_TOKEN !== this.env.CLOUDKIT_API_TOKEN &&
      (mode === "1" || (mode === "qualification" && subject === this.env.ICLOUD_QUALIFICATION_SUBJECT)));
  }

  private requireEnabled(subject: string) {
    if (!this.canEnroll(subject)) throw new CloudKitError("unavailable", "Native iCloud device renewal is unavailable.");
    return this.env.ICLOUD_NATIVE_API_TOKEN!;
  }

  private async requirePrivateAccess(subject: string) {
    const row = await this.env.ICLOUD_DB.prepare("SELECT native_browser_required_at FROM icloud_sessions WHERE product = ? AND subject = ?")
      .bind(this.product.id, subject).first<{ native_browser_required_at: number | null }>();
    if (row?.native_browser_required_at != null) throw browserPairingRequired();
  }

  async begin(subject: string) {
    this.requireEnabled(subject);
    await this.requirePrivateAccess(subject);
    const db = this.env.ICLOUD_DB;
    const ticket = randomTicket();
    const now = Date.now();
    const expiresAt = now + enrollmentLifetime;
    // An accepted finish may run beyond the ticket's expiry while its lease
    // is live. Never purge or supersede that enrollment while verifying Apple.
    await db.prepare(`DELETE FROM icloud_device_enrollments WHERE product = ? AND expires_at <= ?
      AND NOT EXISTS (SELECT 1 FROM icloud_sessions s WHERE s.product = icloud_device_enrollments.product
        AND s.subject = icloud_device_enrollments.subject AND s.lease_id = icloud_device_enrollments.claimed_lease AND s.lease_until > ?)`)
      .bind(this.product.id, now, now).run();
    const count = await db.prepare("SELECT COUNT(*) AS count FROM icloud_devices WHERE product = ? AND subject = ?")
      .bind(this.product.id, subject).first<{ count: number }>();
    if ((count?.count ?? 0) >= maxDevices) throw new CloudKitError("device_limit", "Revoke an old device before enrolling another.");
    const eligible = await db.prepare(`INSERT INTO icloud_device_enrollments
      (product, subject, apple_owner, ticket_hash, expires_at)
      SELECT product, subject, apple_owner, ?, ? FROM icloud_sessions WHERE product = ? AND subject = ? AND ${privateAccessAllowed}
      ON CONFLICT(product, subject) DO UPDATE SET apple_owner = excluded.apple_owner, ticket_hash = excluded.ticket_hash,
        expires_at = excluded.expires_at, device_id = NULL, public_key = NULL, name = NULL, challenge = NULL, claimed_lease = NULL
      WHERE NOT EXISTS (SELECT 1 FROM icloud_sessions s WHERE s.product = icloud_device_enrollments.product
        AND s.subject = icloud_device_enrollments.subject AND s.lease_id = icloud_device_enrollments.claimed_lease AND s.lease_until > ?)`)
      .bind(await digest(ticket), expiresAt, this.product.id, subject, now).run();
    if (eligible.meta.changes !== 1) {
      await this.requirePrivateAccess(subject);
      if (await db.prepare("SELECT 1 FROM icloud_sessions WHERE product = ? AND subject = ?").bind(this.product.id, subject).first()) {
        throw busy();
      }
      throw new CloudKitError("reconnect_required", "Pair the Apple Account before enrolling a native device.");
    }
    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  async list(subject: string) {
    const rows = await this.env.ICLOUD_DB.prepare(`SELECT device_id, name, created_at, last_renewed_at
      FROM icloud_devices WHERE product = ? AND subject = ? ORDER BY created_at DESC LIMIT ?`)
      .bind(this.product.id, subject, maxDevices).all<{ device_id: string; name: string; created_at: number; last_renewed_at: number }>();
    return { items: rows.results.map(row => ({ deviceId: row.device_id, name: row.name,
      createdAt: new Date(row.created_at).toISOString(), lastRenewedAt: new Date(row.last_renewed_at).toISOString() })) };
  }

  async revoke(subject: string, deviceId: string) {
    const removed = await this.env.ICLOUD_DB.prepare("DELETE FROM icloud_devices WHERE product = ? AND subject = ? AND device_id = ?")
      .bind(this.product.id, subject, deviceId).run();
    return { revoked: removed.meta.changes === 1 };
  }

  private async enrollment(ticketHash: string, now: number) {
    return this.env.ICLOUD_DB.prepare(`SELECT e.subject, e.apple_owner, e.expires_at, e.device_id, e.public_key, e.name, e.challenge
      FROM icloud_device_enrollments e JOIN icloud_sessions s ON s.product = e.product AND s.subject = e.subject AND s.apple_owner = e.apple_owner
      WHERE e.product = ? AND e.ticket_hash = ? AND e.expires_at > ? AND e.claimed_lease IS NULL`)
      .bind(this.product.id, ticketHash, now).first<Enrollment>();
  }

  async start(input: z.infer<typeof enrollStartInput>) {
    await importDeviceKey(input.publicKey);
    const ticketHash = await digest(input.ticket);
    const now = Date.now();
    const before = await this.enrollment(ticketHash, now);
    if (!before) throw invalidEnrollment();
    const apiToken = this.requireEnabled(before.subject);
    await this.requirePrivateAccess(before.subject);
    if (!before.public_key) {
      await this.env.ICLOUD_DB.prepare(`UPDATE icloud_device_enrollments SET device_id = ?, public_key = ?, name = ?, challenge = ?
        WHERE product = ? AND ticket_hash = ? AND expires_at > ? AND public_key IS NULL AND claimed_lease IS NULL`)
        .bind(randomTicket(), input.publicKey, input.name, randomTicket(), this.product.id, ticketHash, now).run();
    }
    const row = await this.enrollment(ticketHash, Date.now());
    if (!row?.device_id || !row.challenge || row.public_key !== input.publicKey || row.name !== input.name) throw invalidEnrollment();
    this.requireEnabled(row.subject);
    await this.requirePrivateAccess(row.subject);
    const serverNow = Date.now();
    if (row.expires_at <= serverNow) throw invalidEnrollment();
    return { deviceId: row.device_id, challenge: row.challenge, expiresAt: new Date(row.expires_at).toISOString(),
      serverNow: new Date(serverNow).toISOString(), apiToken };
  }

  private async release(subject: string, lease: string) {
    await this.env.ICLOUD_DB.prepare("UPDATE icloud_sessions SET lease_id = NULL, lease_until = 0 WHERE product = ? AND subject = ? AND lease_id = ?")
      .bind(this.product.id, subject, lease).run();
  }

  private async completeAttempt(subject: string, lease: string, attempt: NativeAttempt, consumeEnrollment = false) {
    const db = this.env.ICLOUD_DB;
    const deleteEnrollment = () => db.prepare("DELETE FROM icloud_device_enrollments WHERE product = ? AND subject = ? AND claimed_lease = ?")
      .bind(this.product.id, subject, lease);
    const denied = attempt.apple?.status === 403 && attempt.apple.error === "PRIVATE_DB_ACCESS_DISABLED";
    const mandatoryFields = denied ? ", native_browser_required_at = COALESCE(native_browser_required_at, ?)" : "";
    const mandatoryValues = denied ? [Date.now()] : [];
    const release = (diagnostics: boolean) => db.prepare(`UPDATE icloud_sessions SET lease_id = NULL, lease_until = 0${mandatoryFields}${diagnostics ? ", " + attemptFields : ""}
      WHERE product = ? AND subject = ? AND lease_id = ?`)
      .bind(...mandatoryValues, ...(diagnostics ? attemptValues(Date.now(), attempt) : []), this.product.id, subject, lease);
    try {
      if (consumeEnrollment) await db.batch([deleteEnrollment(), release(true)]);
      else await release(true).run();
    } catch {
      // Diagnostic persistence must never strand the lease or consume a
      // previously usable credential on a later attempt. The mandatory
      // browser requirement remains in the fallback cleanup.
      if (consumeEnrollment) await db.batch([deleteEnrollment(), release(false)]);
      else await release(false).run();
    }
  }

  private async verifyApple(subject: string, owner: string, token: string, attempt: NativeAttempt) {
    let rotated: string | null = null;
    const client = new CloudKitClient(this.product, this.requireEnabled(subject), token, async next => { rotated = next; },
      diagnostic => { attempt.apple = diagnostic; });
    const account = await client.currentAccount().catch(error => {
      // This exact Apple refusal is different from transient Web Services
      // errors. The native credential cannot authorize the private database.
      if (attempt.apple?.error === "PRIVATE_DB_ACCESS_DISABLED") throw browserPairingRequired();
      throw error;
    });
    attempt.result = "apple_account_mismatch";
    if (account.owner !== owner) throw new CloudKitError("account_mismatch", "Use the Apple Account previously connected to this MCP.");
    attempt.result = "apple_rotation_missing";
    if (!rotated) throw new CloudKitError("reconnect_required", "Apple did not return a usable renewal credential.");
    attempt.result = "credential_encryption_failed";
    return encrypt(this.env.ICLOUD_SESSION_SECRET, this.product, subject, rotated, "device");
  }

  async finish(input: z.infer<typeof enrollFinishInput>) {
    const db = this.env.ICLOUD_DB;
    const ticketHash = await digest(input.ticket);
    const row = await this.enrollment(ticketHash, Date.now());
    if (!row?.public_key || !row.name || row.device_id !== input.deviceId || row.challenge !== input.challenge) throw invalidEnrollment();
    this.requireEnabled(row.subject);
    await this.requirePrivateAccess(row.subject);
    await verifySignature(this.product, row.public_key, "enroll", input.deviceId, input.challenge, input.webToken, input.signature);
    const now = Date.now();
    const lease = crypto.randomUUID();
    const enrollmentMatch = [this.product.id, row.subject, row.apple_owner, ticketHash, input.deviceId, input.challenge, now] as const;
    const pending = `SELECT 1 FROM icloud_device_enrollments WHERE product = ? AND subject = ? AND apple_owner = ?
      AND ticket_hash = ? AND device_id = ? AND challenge = ? AND expires_at > ? AND claimed_lease IS NULL`;
    const [acquired, consumed] = await db.batch([
      db.prepare(`UPDATE icloud_sessions SET ${claimLeaseFields} WHERE product = ? AND subject = ? AND apple_owner = ?
        AND ${privateAccessAllowed} AND (lease_id IS NULL OR lease_until <= ?) AND EXISTS (${pending})`)
        .bind(lease, now + leaseLifetime, this.product.id, row.subject, row.apple_owner, now, ...enrollmentMatch),
      db.prepare(`UPDATE icloud_device_enrollments SET claimed_lease = ? WHERE product = ? AND subject = ? AND apple_owner = ?
        AND ticket_hash = ? AND device_id = ? AND challenge = ? AND expires_at > ? AND claimed_lease IS NULL
        AND EXISTS (SELECT 1 FROM icloud_sessions s WHERE s.product = icloud_device_enrollments.product AND s.subject = icloud_device_enrollments.subject AND s.lease_id = ?)`)
        .bind(lease, ...enrollmentMatch, lease),
    ]);
    if (acquired?.meta.changes !== 1 || consumed?.meta.changes !== 1) {
      if (acquired?.meta.changes === 1) await this.release(row.subject, lease);
      await this.requirePrivateAccess(row.subject);
      if (await this.enrollment(ticketHash, Date.now())) throw busy();
      throw invalidEnrollment();
    }
    const attempt: NativeAttempt = { result: "apple_request_failed" };
    try {
      const encrypted = await this.verifyApple(row.subject, row.apple_owner, input.webToken, attempt);
      attempt.result = "credential_persistence_failed";
      const renewedAt = Date.now();
      const authorized = `SELECT 1 FROM icloud_device_enrollments e JOIN icloud_sessions s ON s.product = e.product AND s.subject = e.subject
        WHERE e.product = ? AND e.subject = ? AND e.apple_owner = ? AND e.ticket_hash = ? AND e.device_id = ? AND e.claimed_lease = ?
          AND s.apple_owner = e.apple_owner AND s.lease_id = ? AND s.lease_until > ?`;
      const match = [this.product.id, row.subject, row.apple_owner, ticketHash, input.deviceId, lease, lease, renewedAt] as const;
      const [inserted, saved] = await db.batch([
        db.prepare(`INSERT INTO icloud_devices (product, device_id, subject, apple_owner, public_key, name, created_at, last_renewed_at)
          SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (${authorized}) AND
          (SELECT COUNT(*) FROM icloud_devices WHERE product = ? AND subject = ?) < ?`)
          .bind(this.product.id, input.deviceId, row.subject, row.apple_owner, row.public_key, row.name, renewedAt, renewedAt,
            ...match, this.product.id, row.subject, maxDevices),
        db.prepare(`UPDATE icloud_sessions SET encrypted_token = ?, credential_source = 'device', token_updated_at = ?,
          disconnected_at = NULL, disconnect_reason = NULL, lease_id = NULL, lease_until = 0, ${attemptFields}
          WHERE product = ? AND subject = ? AND apple_owner = ? AND lease_id = ? AND lease_until > ?
          AND EXISTS (${authorized}) AND EXISTS (SELECT 1 FROM icloud_devices WHERE product = ? AND device_id = ? AND subject = ?)`)
          .bind(encrypted, renewedAt, ...attemptValues(renewedAt, attempt, true), this.product.id, row.subject, row.apple_owner, lease, renewedAt, ...match,
            this.product.id, input.deviceId, row.subject),
      ]);
      if (inserted?.meta.changes !== 1 || saved?.meta.changes !== 1) throw invalidEnrollment();
      return { deviceId: input.deviceId, renewedAt: new Date(renewedAt).toISOString() };
    } finally {
      // Once Apple may have consumed the token, never retry the same enrollment.
      await this.completeAttempt(row.subject, lease, attempt, true);
    }
  }

  private async device(deviceId: string, checkPending = false) {
    const row = await this.env.ICLOUD_DB.prepare(`SELECT d.device_id, d.subject, d.apple_owner, d.public_key FROM icloud_devices d
      JOIN icloud_sessions s ON s.product = d.product AND s.subject = d.subject AND s.apple_owner = d.apple_owner
      WHERE d.product = ? AND d.device_id = ?`).bind(this.product.id, deviceId).first<Device>();
    if (!row && checkPending) {
      const pending = await this.env.ICLOUD_DB.prepare(`SELECT 1 FROM icloud_device_enrollments e
        JOIN icloud_sessions s ON s.product = e.product AND s.subject = e.subject AND s.apple_owner = e.apple_owner
        WHERE e.product = ? AND e.device_id = ? AND (e.expires_at > ? OR
          (e.claimed_lease IS NOT NULL AND s.lease_id = e.claimed_lease AND s.lease_until > ?))`)
        .bind(this.product.id, deviceId, Date.now(), Date.now()).first();
      if (pending) throw busy();
    }
    if (!row) throw invalidDevice();
    return row;
  }

  private async challengeKey() {
    return crypto.subtle.importKey("raw", encoder.encode(this.env.ICLOUD_SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  }

  private challengeData(deviceId: string, purpose: "renew" | "revoke", expiresAt: number, nonce: string) {
    return encoder.encode(`icloud-device-challenge-v1:${this.product.id}:${this.product.container}:${deviceId}:${purpose}:${expiresAt}:${nonce}`);
  }

  async challenge(input: z.infer<typeof challengeInput>) {
    const device = await this.device(input.deviceId, true);
    if (input.purpose === "renew") {
      this.requireEnabled(device.subject);
      await this.requirePrivateAccess(device.subject);
    }
    const serverNow = Date.now();
    const expiresAt = serverNow + challengeLifetime;
    const nonce = randomTicket();
    const mac = await crypto.subtle.sign("HMAC", await this.challengeKey(),
      this.challengeData(input.deviceId, input.purpose, expiresAt, nonce));
    return { challenge: `v1.${expiresAt}.${nonce}.${hex(new Uint8Array(mac))}`, expiresAt: new Date(expiresAt).toISOString(),
      serverNow: new Date(serverNow).toISOString() };
  }

  private async verifyChallenge(deviceId: string, purpose: "renew" | "revoke", value: string) {
    const parts = /^v1\.(\d{13})\.([a-f0-9]{64})\.([a-f0-9]{64})$/u.exec(value);
    if (!parts?.[1] || !parts[2] || !parts[3]) throw invalidDevice();
    const expiresAt = Number(parts[1]), nonce = parts[2];
    const signatureBytes = Uint8Array.from(parts[3].match(/../gu) ?? [], byte => Number.parseInt(byte, 16));
    const now = Date.now();
    if (expiresAt <= now || expiresAt > now + challengeLifetime ||
      !await crypto.subtle.verify("HMAC", await this.challengeKey(), signatureBytes,
        this.challengeData(deviceId, purpose, expiresAt, nonce))) throw invalidDevice();
    return expiresAt;
  }

  async renew(input: z.infer<typeof renewInput>) {
    const db = this.env.ICLOUD_DB;
    const device = await this.device(input.deviceId);
    this.requireEnabled(device.subject);
    await this.requirePrivateAccess(device.subject);
    const expiresAt = await this.verifyChallenge(input.deviceId, "renew", input.challenge);
    await verifySignature(this.product, device.public_key, "renew", input.deviceId, input.challenge, input.webToken, input.signature);
    // Purge only after authenticating the device, and retain expired nonces
    // long beyond the request/lease lifetime to prevent delayed replay races.
    await db.prepare("DELETE FROM icloud_device_replays WHERE product = ? AND expires_at <= ?")
      .bind(this.product.id, Date.now() - replayRetention).run();
    const challengeHash = await digest(input.challenge);
    const now = Date.now();
    if (expiresAt <= now) throw invalidDevice();
    const lease = crypto.randomUUID();
    const match = [this.product.id, input.deviceId, device.subject, device.apple_owner] as const;
    const current = `SELECT 1 FROM icloud_devices WHERE product = ? AND device_id = ? AND subject = ? AND apple_owner = ?`;
    const [acquired, consumed] = await db.batch([
      db.prepare(`UPDATE icloud_sessions SET ${claimLeaseFields} WHERE product = ? AND subject = ? AND apple_owner = ?
        AND ${privateAccessAllowed} AND (lease_id IS NULL OR lease_until <= ?) AND EXISTS (${current})
        AND NOT EXISTS (SELECT 1 FROM icloud_device_replays WHERE product = ? AND challenge_hash = ?)`)
        .bind(lease, now + leaseLifetime, this.product.id, device.subject, device.apple_owner, now, ...match, this.product.id, challengeHash),
      db.prepare(`INSERT INTO icloud_device_replays (product, challenge_hash, device_id, expires_at)
        SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM icloud_sessions WHERE product = ? AND subject = ? AND lease_id = ?)
        ON CONFLICT DO NOTHING`)
        .bind(this.product.id, challengeHash, input.deviceId, expiresAt, this.product.id, device.subject, lease),
    ]);
    if (acquired?.meta.changes !== 1 || consumed?.meta.changes !== 1) {
      if (acquired?.meta.changes === 1) await this.release(device.subject, lease);
      await this.requirePrivateAccess(device.subject);
      const replay = await db.prepare("SELECT 1 FROM icloud_device_replays WHERE product = ? AND challenge_hash = ?")
        .bind(this.product.id, challengeHash).first();
      if (replay) throw invalidDevice();
      await this.device(input.deviceId);
      throw busy();
    }
    const attempt: NativeAttempt = { result: "apple_request_failed" };
    try {
      const encrypted = await this.verifyApple(device.subject, device.apple_owner, input.webToken, attempt);
      attempt.result = "credential_persistence_failed";
      const renewedAt = Date.now();
      const [updated, saved] = await db.batch([
        db.prepare(`UPDATE icloud_devices SET last_renewed_at = ? WHERE product = ? AND device_id = ? AND subject = ? AND apple_owner = ?
          AND EXISTS (SELECT 1 FROM icloud_sessions WHERE product = ? AND subject = ? AND apple_owner = ? AND lease_id = ? AND lease_until > ?)`)
          .bind(renewedAt, ...match, this.product.id, device.subject, device.apple_owner, lease, renewedAt),
        db.prepare(`UPDATE icloud_sessions SET encrypted_token = ?, credential_source = 'device', token_updated_at = ?,
          disconnected_at = NULL, disconnect_reason = NULL, lease_id = NULL, lease_until = 0, ${attemptFields}
          WHERE product = ? AND subject = ? AND apple_owner = ? AND lease_id = ? AND lease_until > ? AND EXISTS (${current})`)
          .bind(encrypted, renewedAt, ...attemptValues(renewedAt, attempt, true), this.product.id, device.subject, device.apple_owner, lease, renewedAt, ...match),
      ]);
      if (updated?.meta.changes !== 1 || saved?.meta.changes !== 1) throw invalidDevice();
      return { renewedAt: new Date(renewedAt).toISOString() };
    } finally {
      await this.completeAttempt(device.subject, lease, attempt);
    }
  }

  async selfRevoke(input: z.infer<typeof revokeInput>) {
    const device = await this.device(input.deviceId);
    await this.verifyChallenge(input.deviceId, "revoke", input.challenge);
    await verifySignature(this.product, device.public_key, "revoke", input.deviceId, input.challenge, "", input.signature);
    const removed = await this.revoke(device.subject, input.deviceId);
    if (!removed.revoked) throw invalidDevice();
    return removed;
  }
}
