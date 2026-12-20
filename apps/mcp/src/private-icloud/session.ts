import { appleSignInURL, CloudKitClient, CloudKitError, type CloudKitProduct, type PersistWebToken, type SessionDisconnectReason } from "./cloudkit.js";

const pairingLifetime = 10 * 60 * 1000;
export const leaseLifetime = 60 * 1000;
const ticketPattern = /^[a-f0-9]{64}$/u;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface ICloudSessionBindings {
  ICLOUD_DB: D1Database;
  CLOUDKIT_API_TOKEN: string;
  ICLOUD_SESSION_SECRET: string;
  ICLOUD_NATIVE_API_TOKEN?: string;
}

export function randomTicket() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function digest(value: string) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))), byte =>
    byte.toString(16).padStart(2, "0")).join("");
}

function invalidPairing() {
  return new CloudKitError("invalid_pairing", "Start a new connection from the MCP.");
}

function requireTicket(value: string) {
  if (!ticketPattern.test(value)) throw invalidPairing();
}

async function encryptionKey(secret: string, product: CloudKitProduct) {
  const source = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({
    name: "HKDF",
    hash: "SHA-256",
    salt: encoder.encode(`fleet-icloud-mcp-v1:${product.id}:${product.container}`),
    info: encoder.encode("apple-web-auth-token"),
  }, source, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

type CredentialSource = "browser" | "device";

function credentialContext(subject: string, source: CredentialSource) {
  // Legacy browser ciphertexts retain their original AAD. Native tokens are
  // separately bound to the native API identifier selection.
  return encoder.encode(source === "browser" ? subject : `${subject}\ndevice`);
}

export async function encrypt(secret: string, product: CloudKitProduct, subject: string, token: string, source: CredentialSource = "browser") {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: credentialContext(subject, source) },
    await encryptionKey(secret, product), encoder.encode(token));
  return JSON.stringify([Array.from(iv), Array.from(new Uint8Array(ciphertext))]);
}

async function decrypt(secret: string, product: CloudKitProduct, subject: string, stored: string, source: CredentialSource) {
  const [iv, ciphertext] = JSON.parse(stored) as [number[], number[]];
  return decoder.decode(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: new Uint8Array(iv), additionalData: credentialContext(subject, source) },
    await encryptionKey(secret, product), new Uint8Array(ciphertext)));
}

export class ICloudSessions {
  constructor(private readonly product: CloudKitProduct, private readonly env: ICloudSessionBindings) {
    if (!env.ICLOUD_DB || !env.CLOUDKIT_API_TOKEN || !env.ICLOUD_SESSION_SECRET || env.ICLOUD_SESSION_SECRET.length < 32) {
      throw new CloudKitError("unavailable", "Private iCloud pairing is not configured.");
    }
  }

  private apiToken(source: CredentialSource) {
    if (source === "browser") return this.env.CLOUDKIT_API_TOKEN;
    const nativeToken = this.env.ICLOUD_NATIVE_API_TOKEN;
    return nativeToken && nativeToken !== this.env.CLOUDKIT_API_TOKEN ? nativeToken : undefined;
  }

  async begin(subject: string, purpose: "connect" | "disconnect" = "connect") {
    const db = this.env.ICLOUD_DB;
    const ticket = randomTicket();
    const expiresAt = Date.now() + pairingLifetime;
    await db.prepare("DELETE FROM icloud_pairings WHERE product = ? AND expires_at <= ?").bind(this.product.id, Date.now()).run();
    await db.prepare(`INSERT INTO icloud_pairings (product, subject, purpose, ticket_hash, expires_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(product, subject) DO UPDATE SET
      purpose = excluded.purpose, ticket_hash = excluded.ticket_hash, expires_at = excluded.expires_at, browser_hash = NULL,
      oauth_state_hash = NULL, verified = 0, pending_owner = NULL, pending_token = NULL, confirmation_hash = NULL`)
      .bind(this.product.id, subject, purpose, await digest(ticket), expiresAt).run();
    return { url: `${this.product.origin}/icloud/${purpose}?ticket=${ticket}`, expiresAt: new Date(expiresAt).toISOString() };
  }

  async open(ticket: string, purpose: "connect" | "disconnect" = "connect") {
    requireTicket(ticket);
    const browser = randomTicket();
    const state = randomTicket();
    const result = await this.env.ICLOUD_DB.prepare(`UPDATE icloud_pairings SET browser_hash = ?, oauth_state_hash = ?
      WHERE product = ? AND ticket_hash = ? AND purpose = ? AND expires_at > ? AND browser_hash IS NULL`)
      .bind(await digest(browser), await digest(state), this.product.id, await digest(ticket), purpose, Date.now()).run();
    if (result.meta.changes !== 1) throw invalidPairing();
    return { browser, state };
  }

  async claimOAuthCallback(browser: string, state: string) {
    requireTicket(browser);
    requireTicket(state);
    const pairing = await this.env.ICLOUD_DB.prepare(`UPDATE icloud_pairings SET oauth_state_hash = NULL
      WHERE product = ? AND browser_hash = ? AND oauth_state_hash = ? AND expires_at > ? AND verified = 0
      RETURNING subject, purpose`).bind(this.product.id, await digest(browser), await digest(state), Date.now()).first<{ subject: string; purpose: "connect" | "disconnect" }>();
    if (!pairing) throw invalidPairing();
    return { subject: pairing.subject, purpose: pairing.purpose };
  }

  async verifyBrowser(browser: string, verifiedSubject: string, purpose: "connect" | "disconnect" = "connect") {
    requireTicket(browser);
    const result = await this.env.ICLOUD_DB.prepare(`UPDATE icloud_pairings SET verified = 1
      WHERE product = ? AND browser_hash = ? AND subject = ? AND purpose = ? AND oauth_state_hash IS NULL AND expires_at > ? AND verified = 0`)
      .bind(this.product.id, await digest(browser), verifiedSubject, purpose, Date.now()).run();
    if (result.meta.changes !== 1) throw invalidPairing();
    return purpose === "connect" ? appleSignInURL(this.product, this.env.CLOUDKIT_API_TOKEN) : null;
  }

  async stageApple(browser: string, token: string) {
    requireTicket(browser);
    if (!token || token.length > 8192) throw invalidPairing();
    const hash = await digest(browser);
    const pairing = await this.env.ICLOUD_DB.prepare(`SELECT subject FROM icloud_pairings
      WHERE product = ? AND browser_hash = ? AND purpose = 'connect' AND verified = 1 AND expires_at > ? AND pending_owner IS NULL`)
      .bind(this.product.id, hash, Date.now()).first<{ subject: string }>();
    if (!pairing) throw invalidPairing();
    let rotated: string | null = null;
    const client = new CloudKitClient(this.product, this.env.CLOUDKIT_API_TOKEN, token, async next => { rotated = next; });
    const account = await client.currentAccount();
    if (!rotated) throw invalidPairing();
    const confirmation = randomTicket();
    const encrypted = await encrypt(this.env.ICLOUD_SESSION_SECRET, this.product, pairing.subject, rotated);
    const saved = await this.env.ICLOUD_DB.prepare(`UPDATE icloud_pairings SET pending_owner = ?, pending_token = ?, confirmation_hash = ?
      WHERE product = ? AND subject = ? AND browser_hash = ? AND purpose = 'connect' AND verified = 1 AND expires_at > ? AND pending_owner IS NULL`)
      .bind(account.owner, encrypted, await digest(confirmation), this.product.id, pairing.subject, hash, Date.now()).run();
    if (saved.meta.changes !== 1) throw invalidPairing();
    return { confirmation, displayName: account.displayName, ownerHint: account.owner.slice(-8) };
  }

  async finish(browser: string, confirmation: string) {
    requireTicket(browser);
    requireTicket(confirmation);
    const hash = await digest(browser);
    const confirmed = await digest(confirmation);
    const now = Date.now();
    const db = this.env.ICLOUD_DB;
    const pairing = await db.prepare(`SELECT subject FROM icloud_pairings WHERE product = ? AND browser_hash = ?
      AND confirmation_hash = ? AND purpose = 'connect' AND verified = 1 AND expires_at > ?`)
      .bind(this.product.id, hash, confirmed, now).first<{ subject: string }>();
    if (!pairing) throw invalidPairing();
    // The owner pin and app/subject uniqueness block cross-account attachment.
    // Deleting a consumed pairing in the same batch blocks replay.
    const [saved] = await db.batch([
      db.prepare(`INSERT INTO icloud_sessions (product, subject, apple_owner, encrypted_token, token_updated_at)
        SELECT product, subject, pending_owner, pending_token, ? FROM icloud_pairings
        WHERE product = ? AND browser_hash = ? AND confirmation_hash = ? AND purpose = 'connect' AND verified = 1 AND expires_at > ?
        AND pending_owner IS NOT NULL AND pending_token IS NOT NULL
        ON CONFLICT DO UPDATE SET encrypted_token = excluded.encrypted_token, credential_source = 'browser', lease_id = NULL, lease_until = 0,
          token_updated_at = excluded.token_updated_at, disconnected_at = NULL, disconnect_reason = NULL
        WHERE icloud_sessions.product = excluded.product AND icloud_sessions.subject = excluded.subject
          AND icloud_sessions.apple_owner = excluded.apple_owner AND (lease_id IS NULL OR lease_until <= ?)`)
        .bind(now, this.product.id, hash, confirmed, now, now),
      db.prepare("DELETE FROM icloud_pairings WHERE product = ? AND browser_hash = ? AND confirmation_hash = ?")
        .bind(this.product.id, hash, confirmed),
    ]);
    if (saved?.meta.changes !== 1) {
      if ((await this.status(pairing.subject)).busy) throw new CloudKitError("busy", "Wait for the current operation to finish and start a new connection from the MCP.");
      throw new CloudKitError("account_mismatch", "Start a new connection using the previously paired Apple Account, or disconnect it first.");
    }
  }

  async finishDisconnect(browser: string) {
    requireTicket(browser);
    const pairing = await this.env.ICLOUD_DB.prepare(`UPDATE icloud_pairings SET verified = 0
      WHERE product = ? AND browser_hash = ? AND purpose = 'disconnect' AND verified = 1 AND expires_at > ? RETURNING subject`)
      .bind(this.product.id, await digest(browser), Date.now()).first<{ subject: string }>();
    if (!pairing) throw invalidPairing();
    try {
      return await this.disconnect(pairing.subject);
    } catch (error) {
      if (error instanceof CloudKitError && error.code === "busy") {
        throw new CloudKitError("busy", "Wait for the current operation to finish and request a new disconnect link from the MCP.");
      }
      throw error;
    }
  }

  async status(subject: string) {
    const row = await this.env.ICLOUD_DB.prepare(`SELECT encrypted_token IS NOT NULL AS has_token, lease_id, lease_until,
      token_updated_at, disconnected_at, disconnect_reason, credential_source, native_apple_error FROM icloud_sessions WHERE product = ? AND subject = ?`)
      .bind(this.product.id, subject).first<{
        has_token: number; lease_id: string | null; lease_until: number;
        token_updated_at: number | null; disconnected_at: number | null; disconnect_reason: SessionDisconnectReason | null; credential_source: CredentialSource;
        native_apple_error: string | null;
      }>();
    const now = Date.now();
    const expiredLease = Boolean(row?.lease_id && row.lease_until <= now);
    const missingNativeIdentifier = Boolean(row?.has_token && row.credential_source === "device" && !this.apiToken("device"));
    const connected = Boolean(row?.has_token && !expiredLease && !missingNativeIdentifier);
    const disconnectedAt = connected ? null : row?.disconnected_at ?? (row?.has_token && expiredLease ? row.lease_until : null);
    return {
      connected,
      busy: Boolean(row?.lease_id && row.lease_until > now),
      lastTokenUpdatedAt: row?.token_updated_at == null ? null : new Date(row.token_updated_at).toISOString(),
      disconnectedAt: disconnectedAt == null ? null : new Date(disconnectedAt).toISOString(),
      disconnectReason: connected ? null : !row ? "not_paired" :
        !row.has_token ? row.disconnect_reason ?? "unknown" : expiredLease ? "lease_expired" : "native_api_identifier_unavailable",
      ...(row?.native_apple_error === "PRIVATE_DB_ACCESS_DISABLED" ? {
        nativeRenewal: { available: false, reason: "browser_pairing_required", reconnectTool: "connect_icloud" },
      } : {}),
    };
  }

  private async revocationKey() {
    return crypto.subtle.importKey("raw", encoder.encode(this.env.ICLOUD_SESSION_SECRET),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  }

  private revocationStateData(browser: string, expiresAt: number) {
    return encoder.encode(`icloud-browser-revoke:${this.product.id}:${this.product.container}:${browser}:${expiresAt}`);
  }

  async beginBrowserRevocation() {
    // This public endpoint must not allocate D1 rows before a Google identity
    // is verified. The signed, expiring state binds the secret browser cookie
    // to the product and the OAuth exchange.
    const browser = randomTicket();
    const expiresAt = Date.now() + pairingLifetime;
    const signature = new Uint8Array(await crypto.subtle.sign("HMAC", await this.revocationKey(),
      this.revocationStateData(browser, expiresAt)));
    const hex = Array.from(signature, byte => byte.toString(16).padStart(2, "0")).join("");
    return { browser, state: `revoke.${expiresAt}.${hex}` };
  }

  async verifyBrowserRevocationState(browser: string, state: string) {
    requireTicket(browser);
    const match = /^revoke\.(\d{13})\.([a-f0-9]{64})$/u.exec(state);
    if (!match?.[1] || !match[2]) throw invalidPairing();
    const expiresAt = Number(match[1]);
    const signature = Uint8Array.from(match[2].match(/../gu) ?? [], byte => Number.parseInt(byte, 16));
    const now = Date.now();
    if (expiresAt <= now || expiresAt > now + pairingLifetime ||
        !await crypto.subtle.verify("HMAC", await this.revocationKey(), signature,
          this.revocationStateData(browser, expiresAt))) throw invalidPairing();
    return expiresAt;
  }

  async verifyBrowserRevocation(browser: string, state: string, verifiedSubject: string) {
    const expiresAt = await this.verifyBrowserRevocationState(browser, state);
    const confirmation = randomTicket();
    const db = this.env.ICLOUD_DB;
    await db.prepare("DELETE FROM icloud_browser_revocations WHERE product = ? AND expires_at <= ?")
      .bind(this.product.id, Date.now()).run();
    const result = await db.prepare(`INSERT INTO icloud_browser_revocations
      (product, browser_hash, oauth_state_hash, subject, confirmation_hash, expires_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(product, browser_hash) DO NOTHING`)
      .bind(this.product.id, await digest(browser), await digest(state), verifiedSubject, await digest(confirmation), expiresAt).run();
    if (result.meta.changes !== 1) throw invalidPairing();
    return confirmation;
  }

  async finishBrowserRevocation(browser: string, confirmation: string) {
    requireTicket(browser);
    requireTicket(confirmation);
    const db = this.env.ICLOUD_DB;
    const now = Date.now();
    const product = this.product.id;
    const match = [product, await digest(browser), await digest(confirmation), now] as const;
    const selector = `SELECT subject FROM icloud_browser_revocations
      WHERE product = ? AND browser_hash = ? AND confirmation_hash = ? AND subject IS NOT NULL AND expires_at > ?`;
    // Revoke the session, pending pairing, and one-shot confirmation in a
    // single D1 transaction. Keep the confirmation if a live session lease
    // prevents revocation, so a verified browser can retry without the MCP.
    const [, , consumed] = await db.batch([
      db.prepare(`DELETE FROM icloud_sessions WHERE product = ? AND subject = (${selector})
        AND (lease_id IS NULL OR lease_until <= ?)`).bind(product, ...match, now),
      db.prepare(`DELETE FROM icloud_pairings WHERE product = ? AND subject = (${selector})
        AND NOT EXISTS (SELECT 1 FROM icloud_sessions s WHERE s.product = icloud_pairings.product
          AND s.subject = icloud_pairings.subject AND s.lease_id IS NOT NULL AND s.lease_until > ?)`).bind(product, ...match, now),
      db.prepare(`DELETE FROM icloud_browser_revocations
        WHERE product = ? AND browser_hash = ? AND confirmation_hash = ? AND subject IS NOT NULL AND expires_at > ?
        AND NOT EXISTS (SELECT 1 FROM icloud_sessions s WHERE s.product = icloud_browser_revocations.product
          AND s.subject = icloud_browser_revocations.subject AND s.lease_id IS NOT NULL AND s.lease_until > ?)`).bind(...match, now),
    ]);
    if (consumed?.meta.changes === 1) return { connected: false };
    if (await db.prepare(selector).bind(...match).first()) {
      throw new CloudKitError("busy", "An iCloud operation is running. Wait for it to finish and retry revocation.");
    }
    throw invalidPairing();
  }

  async disconnect(subject: string) {
    const db = this.env.ICLOUD_DB;
    const now = Date.now();
    const [removed] = await db.batch([
      db.prepare("DELETE FROM icloud_sessions WHERE product = ? AND subject = ? AND (lease_id IS NULL OR lease_until <= ?)")
        .bind(this.product.id, subject, now),
      db.prepare(`DELETE FROM icloud_pairings WHERE product = ? AND subject = ?
        AND NOT EXISTS (SELECT 1 FROM icloud_sessions s WHERE s.product = icloud_pairings.product
          AND s.subject = icloud_pairings.subject AND s.lease_id IS NOT NULL AND s.lease_until > ?)`)
        .bind(this.product.id, subject, now),
    ]);
    // A native enrollment or renewal can hold a lease on a disconnected pin.
    // A disconnect must never report success while that pin can be renewed.
    if (removed?.meta.changes === 0 && await db.prepare("SELECT 1 FROM icloud_sessions WHERE product = ? AND subject = ?")
      .bind(this.product.id, subject).first()) {
      throw new CloudKitError("busy", "Wait for the current operation to finish and retry disconnecting iCloud.");
    }
    return { connected: false };
  }

  async withSession<T>(subject: string, operation: (client: CloudKitClient, owner: string) => Promise<T>): Promise<T> {
    const db = this.env.ICLOUD_DB;
    const lease = crypto.randomUUID();
    const row = await db.prepare(`UPDATE icloud_sessions SET lease_id = ?, lease_until = ?
      WHERE product = ? AND subject = ? AND encrypted_token IS NOT NULL AND lease_id IS NULL
      RETURNING encrypted_token, apple_owner, credential_source`)
      .bind(lease, Date.now() + leaseLifetime, this.product.id, subject)
      .first<{ encrypted_token: string; apple_owner: string; credential_source: CredentialSource }>();
    if (!row) {
      const state = await this.status(subject);
      const retry = state.busy || state.connected;
      throw new CloudKitError(retry ? "busy" : "reconnect_required", retry ? "Another iCloud operation is running." : "Connect your Apple Account using connect_icloud.");
    }
    let persisted = true;
    const persist: PersistWebToken = async (token, reason) => {
      persisted = false;
      const encrypted = token ? await encrypt(this.env.ICLOUD_SESSION_SECRET, this.product, subject, token, row.credential_source) : null;
      const now = Date.now();
      const saved = await db.prepare(`UPDATE icloud_sessions SET encrypted_token = ?, lease_until = ?,
        token_updated_at = COALESCE(?, token_updated_at), disconnected_at = ?, disconnect_reason = ?
        WHERE product = ? AND subject = ? AND lease_id = ?`)
        .bind(encrypted, now + leaseLifetime, token ? now : null, token ? null : now, reason ?? null,
          this.product.id, subject, lease).run();
      if (saved.meta.changes !== 1) throw new CloudKitError("reconnect_required", "The session changed. Connect again.");
      persisted = true;
    };
    try {
      const apiToken = this.apiToken(row.credential_source);
      if (!apiToken) {
        throw new CloudKitError("reconnect_required", "The native iCloud API identifier is unavailable. Connect your Apple Account again using connect_icloud.");
      }
      let token: string;
      try { token = await decrypt(this.env.ICLOUD_SESSION_SECRET, this.product, subject, row.encrypted_token, row.credential_source); }
      catch { await persist(null, "credential_unreadable"); throw new CloudKitError("reconnect_required", "Connect your Apple Account again using connect_icloud."); }
      return await operation(new CloudKitClient(this.product, apiToken, token, persist), row.apple_owner);
    } finally {
      if (persisted) await db.prepare("UPDATE icloud_sessions SET lease_id = NULL, lease_until = 0 WHERE product = ? AND subject = ? AND lease_id = ?")
        .bind(this.product.id, subject, lease).run();
    }
  }
}
