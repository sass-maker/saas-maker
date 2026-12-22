import { z } from "zod";
import { CloudKitError, type CloudKitProduct } from "./cloudkit.js";
import { randomTicket, type ICloudSessionBindings } from "./session.js";
import type { OAuthBindings } from "./oauth.js";

export const hostedDomain = "fleet-icloud-hosted-v1";
export const hostedEnrollmentLifetime = 10 * 60_000;
const challengeLifetime = 90_000;
const encoder = new TextEncoder();
export const hostedTicket = z.string().regex(/^[a-f0-9]{64}$/u);
const publicKey = z.string().regex(/^[A-Za-z0-9_-]{87}$/u);
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/u);

export const hostedEnrollmentStart = z.strictObject({ ticket: hostedTicket, publicKey });
export const hostedEnrollmentFinish = z.strictObject({
  ticket: hostedTicket, deviceId: hostedTicket, challenge: hostedTicket,
  webToken: z.string().min(1).max(8192), signature,
});
export const hostedSignedInput = z.strictObject({
  deviceId: hostedTicket, challenge: z.string().max(256), payload: z.string().max(600_000), signature,
});
export const hostedEpoch = z.uuid().regex(/^[a-f0-9-]+$/u);
export const hostedInteger = z.number().int().safe();
export const hostedRevision = hostedInteger.min(1);
export const hostedAuthoritySchema = z.strictObject({
  epoch: hostedEpoch, consentRevision: hostedRevision, nativeRevision: hostedRevision,
  state: z.enum(["staging", "active", "frozen", "cancelled"]),
  sequence: hostedInteger.min(0), mcpAllowed: z.boolean(), nativeAllowed: z.boolean(),
});
export type HostedAuthority = z.infer<typeof hostedAuthoritySchema>;
export type HostedPrincipal = { issuer: string; subject: string; appleOwnerFingerprint: string };
export interface HostedProofBindings extends ICloudSessionBindings, OAuthBindings {
  ICLOUD_QUALIFICATION_SUBJECT?: string;
}
export type HostedFence = {
  subject: string; apple_owner: string; state: "preparing" | "hosted" | "aborted";
  device_id: string; public_key: string; epoch: string | null; native_revision: number | null;
  pending_device_id: string | null; pending_public_key: string | null; pending_native_revision: number | null;
};
export const hostedFenceFields = "subject,apple_owner,state,device_id,public_key,epoch,native_revision,pending_device_id,pending_public_key,pending_native_revision";


export function hostedJson(value: string): unknown {
  if (encoder.encode(value).byteLength > 600_000) throw new CloudKitError("invalid_input", "Check the exact hosted journal request.");
  try { return JSON.parse(value); } catch { throw new CloudKitError("invalid_input", "Check the exact hosted journal request."); }
}
export function hostedIso(value: number) { return new Date(value).toISOString(); }
function hex(bytes: Uint8Array) {
  return Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
}
function invalidProof() {
  return new CloudKitError("invalid_device", "The hosted journal device is not authorized.");
}

/** Stateless, product/container-bound challenges. Only a subsequently verified
 * device signature may consume the replay nonce in the product's D1 store. */
export class HostedChallenges {
  constructor(private readonly product: CloudKitProduct, private readonly secret: string) {}

  private data(deviceId: string, action: string, expiresAt: number, nonce: string) {
    return encoder.encode(`${hostedDomain}:${this.product.id}:${this.product.container}:${deviceId}:${action}:${expiresAt}:${nonce}`);
  }
  private key() {
    return crypto.subtle.importKey("raw", encoder.encode(this.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  }
  async issue(deviceId: string, purpose: string) {
    const now = Date.now(), expiresAt = now + challengeLifetime, nonce = randomTicket();
    const mac = await crypto.subtle.sign("HMAC", await this.key(), this.data(deviceId, purpose, expiresAt, nonce));
    return { challenge: `v1.${expiresAt}.${nonce}.${hex(new Uint8Array(mac))}`, expiresAt: hostedIso(expiresAt), serverNow: hostedIso(now) };
  }
  async verify(deviceId: string, purpose: string, challenge: string): Promise<number> {
    const parts = /^v1\.(\d{13})\.([a-f0-9]{64})\.([a-f0-9]{64})$/u.exec(challenge);
    if (!parts?.[1] || !parts[2] || !parts[3]) throw invalidProof();
    const expiresAt = Number(parts[1]), now = Date.now();
    const mac = Uint8Array.from(parts[3].match(/../gu) ?? [], byte => Number.parseInt(byte, 16));
    if (expiresAt <= now || expiresAt > now + challengeLifetime || !await crypto.subtle.verify("HMAC", await this.key(), mac,
      this.data(deviceId, purpose, expiresAt, parts[2]))) throw invalidProof();
    return expiresAt;
  }
}
