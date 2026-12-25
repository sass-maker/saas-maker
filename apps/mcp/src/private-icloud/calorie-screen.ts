import { z } from "zod";
import { CloudKitError } from "./cloudkit.js";
import type { HostedAuthority, HostedFence, HostedProofBindings } from "./hosted-proof.js";
import { digest, randomTicket } from "./session.js";

const ticket = z.string().regex(/^[a-f0-9]{64}$/u);
export const screenInput = z.strictObject({ confirm: z.literal(true), requestToken: ticket.optional() });
const answer = z.strictObject({
  requestId: ticket, confirm: z.literal(true),
  jpeg: z.base64().max(320_000).nullable(),
});
type Row = { request_id: string; expires_at: number; response: ArrayBuffer | null };
const bytes = new TextEncoder();
const unavailable = () => new CloudKitError("consent_changed", "This screen request is unavailable.");

// Bind both sides to the exact replica and consent generation. The requesting
// bearer and random pickup token never reach the phone or storage.
export class CalorieScreen {
  private readonly binding: string;
  constructor(private env: HostedProofBindings, private fence: HostedFence, state: HostedAuthority) {
    if (!state.mcpAllowed || !state.nativeAllowed || state.state !== "active" || fence.state !== "hosted" ||
        fence.pending_device_id || fence.epoch !== state.epoch || fence.native_revision !== state.nativeRevision) throw unavailable();
    this.binding = JSON.stringify([fence.subject, fence.apple_owner, fence.device_id, state.epoch, state.nativeRevision, state.consentRevision]);
  }

  async pending() {
    const row = await this.env.ICLOUD_DB.prepare(`SELECT request_id,expires_at FROM calorie_screen_requests
      WHERE subject=? AND binding=? AND expires_at>? AND response IS NULL`)
      .bind(this.fence.subject, this.binding, Date.now()).first<Row>();
    return row ? { requestId:row.request_id, expiresAt:row.expires_at } : undefined;
  }

  private async key() {
    const secret = await crypto.subtle.importKey("raw", bytes.encode(this.env.ICLOUD_SESSION_SECRET), "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({name:"HKDF", hash:"SHA-256", salt:bytes.encode("calorie-screen-v1"),
      info:bytes.encode(this.binding)}, secret, {name:"AES-GCM", length:256}, false, ["encrypt","decrypt"]);
  }

  async respond(input: unknown) {
    const { requestId, jpeg } = answer.parse(input);
    let response = new Uint8Array([0]);
    if (jpeg !== null) {
      if (!jpeg.startsWith("/9j/") || !atob(jpeg).endsWith("\xff\xd9")) throw new CloudKitError("invalid_input","Expected a JPEG preview.");
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = await crypto.subtle.encrypt({name:"AES-GCM", iv, additionalData:bytes.encode(requestId)}, await this.key(), bytes.encode(jpeg));
      response = new Uint8Array(12 + encrypted.byteLength);
      response.set(iv);
      response.set(new Uint8Array(encrypted),12);
    }
    const updated = await this.env.ICLOUD_DB.prepare(`UPDATE calorie_screen_requests SET response=?
      WHERE subject=? AND binding=? AND request_id=? AND expires_at>? AND response IS NULL`)
      .bind(response, this.fence.subject, this.binding, requestId, Date.now()).run();
    if (updated.meta.changes !== 1) throw unavailable();
    return { accepted:true };
  }

  async exchange(authorization: string, args: unknown) {
    const { requestToken } = screenInput.parse(args);
    const token = requestToken ?? randomTicket();
    const id = await digest(token);
    const caller = await digest(authorization);
    const db = this.env.ICLOUD_DB;
    if (!requestToken) {
      const now = Date.now(), expiresAt = now + 120_000;
      const created = await db.prepare(`INSERT INTO calorie_screen_requests(subject,binding,request_id,caller,expires_at)
        VALUES (?,?,?,?,?) ON CONFLICT(subject) DO UPDATE SET binding=excluded.binding,request_id=excluded.request_id,
        caller=excluded.caller,expires_at=excluded.expires_at,response=NULL WHERE expires_at<=? OR binding!=excluded.binding
        OR (caller=excluded.caller AND response IS NOT NULL)`)
        .bind(this.fence.subject,this.binding,id,caller,expiresAt,now).run();
      if (!created.meta.changes) throw new CloudKitError("busy","Another request is waiting for approval or pickup. Retry after two minutes.");
      return { data:{ status:"waiting", requestToken:token, expiresAt, code:id.slice(0,6) } };
    }
    const where = "subject=? AND binding=? AND request_id=? AND caller=? AND expires_at>?";
    const values = [this.fence.subject,this.binding,id,caller,Date.now()];
    const row = await db.prepare(`DELETE FROM calorie_screen_requests WHERE ${where} AND response IS NOT NULL RETURNING response`)
      .bind(...values).first<Row>();
    if (!row?.response) {
      const active = await db.prepare(`SELECT expires_at FROM calorie_screen_requests WHERE ${where}`).bind(...values).first<Row>();
      if (!active) throw unavailable();
      return { data:{ status:"waiting", expiresAt:active.expires_at } };
    }
    const stored = new Uint8Array(row.response);
    if (stored.length === 1 && stored[0] === 0) return { data:{ status:"declined" } };
    const plain = await crypto.subtle.decrypt({name:"AES-GCM", iv:stored.slice(0,12), additionalData:bytes.encode(id)},await this.key(),stored.slice(12));
    return { data:{ status:"shared", code:id.slice(0,6) }, image:new TextDecoder().decode(plain) };
  }
}
