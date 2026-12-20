import { appleSignInURL, CloudKitClient, CloudKitError, type CloudKitProduct, type PersistWebToken, type SessionDisconnectReason } from "./cloudkit.js";

const pairingLifetime = 10 * 60 * 1000;
const leaseLifetime = 60 * 1000;
const ticketPattern = /^[a-f0-9]{64}$/u;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface ICloudSessionBindings {
  ICLOUD_DB: D1Database;
  CLOUDKIT_API_TOKEN: string;
  ICLOUD_SESSION_SECRET: string;
}

function randomTicket() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function digest(value: string) {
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

async function encrypt(secret: string, product: CloudKitProduct, subject: string, token: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(subject) },
    await encryptionKey(secret, product), encoder.encode(token));
  return JSON.stringify([Array.from(iv), Array.from(new Uint8Array(ciphertext))]);
}

async function decrypt(secret: string, product: CloudKitProduct, subject: string, stored: string) {
  const [iv, ciphertext] = JSON.parse(stored) as [number[], number[]];
  return decoder.decode(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: new Uint8Array(iv), additionalData: encoder.encode(subject) },
    await encryptionKey(secret, product), new Uint8Array(ciphertext)));
}

export class ICloudSessions {
  constructor(private readonly product: CloudKitProduct, private readonly env: ICloudSessionBindings) {
    if (!env.ICLOUD_DB || !env.CLOUDKIT_API_TOKEN || !env.ICLOUD_SESSION_SECRET || env.ICLOUD_SESSION_SECRET.length < 32) {
      throw new CloudKitError("unavailable", "Private iCloud pairing is not configured.");
    }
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
        ON CONFLICT DO UPDATE SET encrypted_token = excluded.encrypted_token, lease_id = NULL, lease_until = 0,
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
    return this.disconnect(pairing.subject);
  }

  async status(subject: string) {
    const row = await this.env.ICLOUD_DB.prepare(`SELECT encrypted_token IS NOT NULL AS has_token, lease_id, lease_until,
      token_updated_at, disconnected_at, disconnect_reason FROM icloud_sessions WHERE product = ? AND subject = ?`)
      .bind(this.product.id, subject).first<{
        has_token: number; lease_id: string | null; lease_until: number;
        token_updated_at: number | null; disconnected_at: number | null; disconnect_reason: SessionDisconnectReason | null;
      }>();
    const expiredLease = Boolean(row?.lease_id && row.lease_until <= Date.now());
    const connected = Boolean(row?.has_token && !expiredLease);
    const disconnectedAt = connected ? null : row?.disconnected_at ?? (row?.has_token && expiredLease ? row.lease_until : null);
    return {
      connected,
      busy: connected && Boolean(row?.lease_id),
      lastTokenUpdatedAt: row?.token_updated_at == null ? null : new Date(row.token_updated_at).toISOString(),
      disconnectedAt: disconnectedAt == null ? null : new Date(disconnectedAt).toISOString(),
      disconnectReason: connected ? null : !row ? "not_paired" :
        !row.has_token ? row.disconnect_reason ?? "unknown" : "lease_expired",
    };
  }

  async beginBrowserRevocation() {
    const db = this.env.ICLOUD_DB;
    const browser = randomTicket(), state = randomTicket();
    await db.prepare("DELETE FROM icloud_browser_revocations WHERE product = ? AND expires_at <= ?")
      .bind(this.product.id, Date.now()).run();
    await db.prepare("INSERT INTO icloud_browser_revocations (product, browser_hash, oauth_state_hash, expires_at) VALUES (?, ?, ?, ?)")
      .bind(this.product.id, await digest(browser), await digest(state), Date.now() + pairingLifetime).run();
    return { browser, state: `revoke.${state}` };
  }

  async claimBrowserRevocation(browser: string, state: string) {
    requireTicket(browser);
    if (!state.startsWith("revoke.")) throw invalidPairing();
    const nonce = state.slice("revoke.".length);
    requireTicket(nonce);
    const result = await this.env.ICLOUD_DB.prepare(`UPDATE icloud_browser_revocations SET oauth_state_hash = NULL
      WHERE product = ? AND browser_hash = ? AND oauth_state_hash = ? AND subject IS NULL AND expires_at > ?`)
      .bind(this.product.id, await digest(browser), await digest(nonce), Date.now()).run();
    if (result.meta.changes !== 1) throw invalidPairing();
  }

  async verifyBrowserRevocation(browser: string, verifiedSubject: string) {
    requireTicket(browser);
    const confirmation = randomTicket();
    const result = await this.env.ICLOUD_DB.prepare(`UPDATE icloud_browser_revocations SET subject = ?, confirmation_hash = ?
      WHERE product = ? AND browser_hash = ? AND oauth_state_hash IS NULL AND subject IS NULL AND expires_at > ?`)
      .bind(verifiedSubject, await digest(confirmation), this.product.id, await digest(browser), Date.now()).run();
    if (result.meta.changes !== 1) throw invalidPairing();
    return confirmation;
  }

  async finishBrowserRevocation(browser: string, confirmation: string) {
    requireTicket(browser);
    requireTicket(confirmation);
    const revoked = await this.env.ICLOUD_DB.prepare(`DELETE FROM icloud_browser_revocations
      WHERE product = ? AND browser_hash = ? AND confirmation_hash = ? AND subject IS NOT NULL AND expires_at > ? RETURNING subject`)
      .bind(this.product.id, await digest(browser), await digest(confirmation), Date.now()).first<{ subject: string }>();
    if (!revoked) throw invalidPairing();
    return this.disconnect(revoked.subject);
  }

  async disconnect(subject: string) {
    const db = this.env.ICLOUD_DB;
    const [removed] = await db.batch([
      db.prepare("DELETE FROM icloud_sessions WHERE product = ? AND subject = ? AND (lease_id IS NULL OR lease_until <= ?)")
        .bind(this.product.id, subject, Date.now()),
      db.prepare("DELETE FROM icloud_pairings WHERE product = ? AND subject = ?").bind(this.product.id, subject),
    ]);
    if (removed?.meta.changes === 0 && (await this.status(subject)).connected) throw new CloudKitError("busy", "Wait for the current operation to finish and request a new disconnect link from the MCP.");
    return { connected: false };
  }

  async withSession<T>(subject: string, operation: (client: CloudKitClient, owner: string) => Promise<T>): Promise<T> {
    const db = this.env.ICLOUD_DB;
    const lease = crypto.randomUUID();
    const row = await db.prepare(`UPDATE icloud_sessions SET lease_id = ?, lease_until = ?
      WHERE product = ? AND subject = ? AND encrypted_token IS NOT NULL AND lease_id IS NULL
      RETURNING encrypted_token, apple_owner`)
      .bind(lease, Date.now() + leaseLifetime, this.product.id, subject)
      .first<{ encrypted_token: string; apple_owner: string }>();
    if (!row) {
      const state = await this.status(subject);
      throw new CloudKitError(state.connected ? "busy" : "reconnect_required", state.connected ? "Another iCloud operation is running." : "Connect your Apple Account using connect_icloud.");
    }
    let persisted = true;
    const persist: PersistWebToken = async (token, reason) => {
      persisted = false;
      const encrypted = token ? await encrypt(this.env.ICLOUD_SESSION_SECRET, this.product, subject, token) : null;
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
      let token: string;
      try { token = await decrypt(this.env.ICLOUD_SESSION_SECRET, this.product, subject, row.encrypted_token); }
      catch { await persist(null, "credential_unreadable"); throw new CloudKitError("reconnect_required", "Connect your Apple Account again using connect_icloud."); }
      return await operation(new CloudKitClient(this.product, this.env.CLOUDKIT_API_TOKEN, token, persist), row.apple_owner);
    } finally {
      if (persisted) await db.prepare("UPDATE icloud_sessions SET lease_id = NULL, lease_until = 0 WHERE product = ? AND subject = ? AND lease_id = ?")
        .bind(this.product.id, subject, lease).run();
    }
  }
}
