/**
 * Passkey vault sync — Phase 2 client (cross-device sign-in).
 *
 * Talks to /api/vault-sync/: the Phase 1 vault record travels as an opaque
 * server-side blob so a provider-synced passkey can sign the user in on a
 * brand-new device. The server never decrypts; every request is gated by a
 * WebAuthn assertion over a server challenge (Phase 1 security ruling: a
 * provider-account compromise alone must not yield both the passkey and the
 * ciphertext without a live verified ceremony).
 *
 * Sync is BEST-EFFORT everywhere: the local vault is the product. Upload
 * failure never fails enrollment (dirty flag + retry piggybacked on the
 * next unlock's ceremony); DELETE failure is logged and left to the
 * server-side 370-day TTL; any sign-in failure falls through to normal
 * login with nothing persisted.
 */

import { browser } from '$app/environment';
import { writable } from 'svelte/store';
import {
  RP_ID,
  isCeremonyCancelled,
  saveVaultRecord,
  type AssertionWire,
  type RegistrationWire,
  type VaultRecord
} from '$lib/passkeyVault';
import {
  PRF_INPUT,
  b64urlToBytes,
  bytesToB64url,
  b64ToBytes,
  hexToBytes,
  deriveKek,
  unwrapDek,
  decryptNsec,
  zeroize
} from '$lib/passkeyVaultCrypto';
import { getPublicKey } from 'nostr-tools';

/**
 * LAUNCHED (July 2026): cross-device vault sync is live. The CI flag-guard
 * (.github/workflows/checks.yaml) now pins this to true — an un-flip would
 * silently dark-ship sign-in on other devices; roll back only via a
 * deliberate PR that updates the guard in the same change (R3 ruling).
 */
export const PASSKEY_SYNC_ENABLED = true;

/**
 * LAUNCHED (July 2026) together with PASSKEY_SYNC_ENABLED (R3: both flip in
 * one PR with the guard). Gates the signup "Secure your account" step.
 */
export const PASSKEY_SIGNUP_ENABLED = true;

/** '1' = user opted in (R1 default-ON at enrollment); '0' = explicitly off.
 * ABSENT = off — pre-Phase-2 enrollments must never surprise-upload. */
export const SYNC_ENABLED_KEY = 'nostrcooking_vault_sync_enabled';
/** Set until an upload is stored; retried on the next unlock ceremony. */
export const SYNC_PENDING_KEY = 'nostrcooking_vault_sync_pending';

export class PasskeySyncError extends Error {}
/** Sign-in failed before anything was persisted — caller falls through. */
export class SyncSignInError extends PasskeySyncError {}

export const PASSKEY_NOT_READY_MESSAGE =
  "This passkey isn't ready on this device yet. Sign in with it once on the device where you " +
  "set it up, with 'Sign in on other devices' turned on.";

/**
 * The picked passkey has no server copy (and no vault on this device holds
 * it): it was set up elsewhere without sync, or that device hasn't uploaded
 * yet. The server's uniform 404 can't say more, by design.
 */
export class PasskeyNotReadyError extends SyncSignInError {
  constructor() {
    super(PASSKEY_NOT_READY_MESSAGE);
  }
}

export function isSyncEnabled(): boolean {
  return browser && localStorage.getItem(SYNC_ENABLED_KEY) === '1';
}

export function setSyncEnabled(on: boolean): void {
  if (browser) localStorage.setItem(SYNC_ENABLED_KEY, on ? '1' : '0');
}

/**
 * When this device last renewed the server copy's expiry (an accepted
 * refresh or upload). Unlocks renew it at most once a day: plenty for a
 * 370-day TTL, and the other unlocks need no network at all.
 */
export const SYNC_REFRESHED_AT_KEY = 'nostrcooking_vault_sync_refreshed_at';
export const SYNC_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function isRefreshDue(now = Date.now()): boolean {
  if (!browser) return false;
  const last = Number(localStorage.getItem(SYNC_REFRESHED_AT_KEY));
  return !Number.isFinite(last) || last <= 0 || now - last >= SYNC_REFRESH_INTERVAL_MS;
}

function markRefreshed(now = Date.now()): void {
  if (browser) localStorage.setItem(SYNC_REFRESHED_AT_KEY, String(now));
}

/**
 * Set when the server copy was stored from a registration response
 * (unconfirmed server-side): the next unlock spends its assertion on a
 * refresh, which confirms it. Cleared by any accepted assertion.
 */
export const SYNC_SERVER_UNCONFIRMED_KEY = 'nostrcooking_vault_sync_server_unconfirmed';

export function isServerCopyUnconfirmed(): boolean {
  return browser && localStorage.getItem(SYNC_SERVER_UNCONFIRMED_KEY) === '1';
}

export function setServerCopyUnconfirmed(on: boolean): void {
  if (!browser) return;
  if (on) localStorage.setItem(SYNC_SERVER_UNCONFIRMED_KEY, '1');
  else localStorage.removeItem(SYNC_SERVER_UNCONFIRMED_KEY);
}

export function isUploadPending(): boolean {
  return browser && localStorage.getItem(SYNC_PENDING_KEY) === '1';
}

/** The same flag for Settings, which fills it in: an upload can finish after the page has drawn. */
export const uploadPending = writable(false);

export function setUploadPending(pending: boolean): void {
  if (!browser) return;
  if (pending) localStorage.setItem(SYNC_PENDING_KEY, '1');
  else localStorage.removeItem(SYNC_PENDING_KEY);
  uploadPending.set(pending);
}

/** The record's syncable entry (has SPKI). Pre-Phase-2 records return null. */
export function syncableKeyEntry(record: VaultRecord | null) {
  if (!record) return null;
  return (
    record.keys.find((k) => typeof k.spki === 'string' && (k.alg === -7 || k.alg === -257)) ??
    null
  );
}

// ── HTTP ────────────────────────────────────────────────────────

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return Array.from(digest)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Deadlines for the vault-sync requests. The challenge is awaited BEFORE a
 * passkey prompt (unlock, signup) and the signup upload is awaited before
 * the step can finish, so neither may hang: past the deadline they count
 * as failed — an unlock then goes ahead locally, a signup asks for the
 * backup key, and the upload stays pending for the next unlock.
 */
export const CHALLENGE_TIMEOUT_MS = 5_000;
export const UPLOAD_TIMEOUT_MS = 10_000;

/** Fetch a server challenge. Throws on any failure, including the deadline. */
export async function fetchChallenge(): Promise<string> {
  const res = await fetch('/api/vault-sync/challenge', {
    method: 'POST',
    signal: AbortSignal.timeout(CHALLENGE_TIMEOUT_MS)
  });
  if (!res.ok) throw new PasskeySyncError(`challenge fetch failed (${res.status})`);
  const body = await res.json();
  if (typeof body?.challenge !== 'string') throw new PasskeySyncError('bad challenge response');
  return body.challenge;
}

/** Like fetchChallenge but never throws — sync is best-effort. */
export async function fetchChallengeSafe(): Promise<string | null> {
  try {
    return await fetchChallenge();
  } catch {
    return null;
  }
}

/**
 * Upload the vault record. The assertion must be over a server challenge
 * from the SAME ceremony budget (enrollment verify-get or an unlock).
 * Returns true on success; false leaves the upload pending for retry.
 *
 * The SPKI submitted MUST belong to the ASSERTING credential: the server
 * keys the blob by sha256(assertion.credentialId) and TOFU-verifies the
 * assertion against the submitted key, so any other entry's SPKI fails
 * verification (uniform 404). Identical to the old first-syncable-entry
 * behavior for single-key records; correct once keys[] grows a second
 * entry (multi-passkey fast-follow).
 */
export async function uploadVault(
  record: VaultRecord,
  assertion: AssertionWire
): Promise<boolean> {
  const entry =
    record.keys.find(
      (k) =>
        k.credentialId === assertion.credentialId &&
        typeof k.spki === 'string' &&
        (k.alg === -7 || k.alg === -257)
    ) ?? null;
  if (!entry) return false;
  // Pending until the server says it's stored, so Settings never claims it early.
  setUploadPending(true);
  try {
    const res = await fetch('/api/vault-sync', {
      method: 'PUT',
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        blob: JSON.stringify(record),
        spki: entry.spki,
        alg: entry.alg,
        assertion
      })
    });
    if (!res.ok) return false;
    setUploadPending(false);
    // An upload that REPLACED an unconfirmed entry's key stays unconfirmed
    // server-side: keep the flag so the next unlock's refresh confirms it.
    const body = await res.json().catch(() => null);
    setServerCopyUnconfirmed(body?.unconfirmed === true);
    markRefreshed();
    return true;
  } catch {
    return false;
  }
}

/**
 * First upload authorized by a one-prompt enrollment's registration response
 * (no assertion exists yet). The server stores it UNCONFIRMED; the next
 * unlock's refresh confirms it. Returns true on success; false marks the
 * upload pending, so that unlock uploads with its assertion instead.
 */
export async function uploadVaultWithRegistration(
  record: VaultRecord,
  registration: RegistrationWire
): Promise<boolean> {
  const entry =
    record.keys.find(
      (k) =>
        k.credentialId === registration.credentialId &&
        typeof k.spki === 'string' &&
        (k.alg === -7 || k.alg === -257)
    ) ?? null;
  if (!entry) return false;
  // Pending until the server says it's stored, so Settings never claims it early.
  setUploadPending(true);
  try {
    const res = await fetch('/api/vault-sync', {
      method: 'PUT',
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        blob: JSON.stringify(record),
        spki: entry.spki,
        alg: entry.alg,
        registration
      })
    });
    if (!res.ok) return false;
    setUploadPending(false);
    setServerCopyUnconfirmed(true);
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep the synced copy alive. An unlock with sync on spends its ceremony's
 * assertion here (at most once a day per device — isRefreshDue), so the
 * entry's 370-day expiry runs from the last time the passkey was used on
 * ANY device, the same-device unlock included. A verified assertion-gated fetch rewrites the entry with a
 * fresh TTL (KV has no touch primitive). If the entry is gone (expired, or
 * never landed) the server answers 404 without redeeming the challenge — an
 * absent entry has no key to verify against — so the same assertion
 * re-uploads it. Never throws; false means nothing was refreshed this time.
 */
export async function refreshVaultEntry(
  record: VaultRecord,
  assertion: AssertionWire
): Promise<boolean> {
  try {
    const hash = await sha256Hex(b64urlToBytes(assertion.credentialId));
    const res = await fetch(`/api/vault-sync/${hash}`, {
      method: 'POST',
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assertion })
    });
    if (res.ok) {
      markRefreshed();
      setServerCopyUnconfirmed(false);
      return true;
    }
    if (res.status === 404) return uploadVault(record, assertion);
    return false;
  } catch {
    return false;
  }
}

/**
 * Delete the server blob. Best-effort by ruling: a 404 is SUCCESS (the
 * uniform-404 design means "absent or unauthorized are indistinguishable";
 * for the owner's own delete that reads as already-gone — idempotency lives
 * here, client-side). Other failures are logged and abandoned: after
 * removal there is no credential left to assert with, so the server-side
 * 370-day TTL is the backstop. Never throws, never schedules retries.
 */
export async function deleteVaultBlob(assertion: AssertionWire): Promise<void> {
  try {
    const hash = await sha256Hex(b64urlToBytes(assertion.credentialId));
    const res = await fetch(`/api/vault-sync/${hash}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assertion })
    });
    if (!res.ok && res.status !== 404) {
      console.warn('[VaultSync] blob delete failed; server TTL is the backstop', res.status);
    }
  } catch (e) {
    console.warn('[VaultSync] blob delete failed; server TTL is the backstop', e);
  }
}

// ── New-device sign-in ──────────────────────────────────────────

export interface SyncSignInResult {
  /** Decrypted key — memory only; AuthManager builds the signer from it. */
  privkeyHex: string;
  /** The fetched record — AuthManager persists it AFTER the session is live. */
  record: VaultRecord;
}

function isValidRecordShape(r: any): r is VaultRecord {
  return (
    !!r &&
    r.version === 1 &&
    typeof r.pubkey === 'string' &&
    /^[0-9a-f]{64}$/.test(r.pubkey) &&
    typeof r.nsecCiphertext === 'string' &&
    Array.isArray(r.keys) &&
    r.keys.length > 0 &&
    r.keys.every(
      (k: any) =>
        k &&
        typeof k.credentialId === 'string' &&
        typeof k.wrappedDek === 'string' &&
        typeof k.dekIv === 'string'
    )
  );
}

/** A passkey the user picked from the OS list, with this ceremony's PRF output. */
export interface PickedPasskey {
  credentialId: string;
  /** 32 bytes; callers must zeroize it (openSyncedVault does). */
  prfOutput: Uint8Array;
  assertion: AssertionWire;
}

/**
 * Discoverable get(): empty allowCredentials, so the OS lists every
 * zap.cooking passkey and the user picks one. One prompt carries both the
 * challenge and prf.eval (the PRF input is the same for every credential).
 * With a null challenge (sync service unreachable) the assertion is local
 * only — enough to unlock a credential this device's vault already holds.
 */
export async function pickPasskey(challenge: string | null): Promise<PickedPasskey> {
  if (!browser) throw new SyncSignInError('browser required');
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: (challenge
        ? b64urlToBytes(challenge)
        : crypto.getRandomValues(new Uint8Array(32))) as BufferSource,
      rpId: RP_ID,
      allowCredentials: [],
      userVerification: 'required',
      extensions: { prf: { eval: { first: new TextEncoder().encode(PRF_INPUT) } } } as any
    }
  })) as PublicKeyCredential | null;
  if (!cred) throw new SyncSignInError('No credential returned');

  const res = cred.response as AuthenticatorAssertionResponse;
  const ext = (cred.getClientExtensionResults() as any)?.prf?.results?.first;
  let prfOutput: Uint8Array | null = null;
  if (ext instanceof ArrayBuffer) prfOutput = new Uint8Array(ext);
  else if (ArrayBuffer.isView(ext)) {
    prfOutput = new Uint8Array(ext.buffer, ext.byteOffset, ext.byteLength);
  }
  if (!prfOutput || prfOutput.length !== 32) {
    // Hybrid/QR cross-device assertions historically drop PRF — fail closed,
    // the overlay falls through to normal login.
    throw new SyncSignInError('This passkey flow did not provide the required key material');
  }

  return {
    credentialId: cred.id,
    prfOutput,
    assertion: {
      credentialId: cred.id,
      signature: bytesToB64url(new Uint8Array(res.signature)),
      authenticatorData: bytesToB64url(new Uint8Array(res.authenticatorData)),
      clientDataJSON: bytesToB64url(new Uint8Array(res.clientDataJSON))
    }
  };
}

/**
 * The picked passkey's server copy: assertion-gated blob fetch → local
 * decrypt with the PRF-derived KEK → byte-verify the key against the record
 * pubkey. Throws SyncSignInError with NOTHING persisted; only AuthManager
 * persists, after the session is established. Zeroizes picked.prfOutput.
 */
export async function openSyncedVault(picked: PickedPasskey): Promise<SyncSignInResult> {
  const { credentialId, prfOutput, assertion } = picked;
  let blob: string;
  let notReady = false;
  try {
    const hash = await sha256Hex(b64urlToBytes(credentialId));
    const httpRes = await fetch(`/api/vault-sync/${hash}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assertion })
    });
    notReady = httpRes.status === 404;
    if (!httpRes.ok) throw new Error(String(httpRes.status));
    const body = await httpRes.json();
    if (typeof body?.blob !== 'string') throw new Error('no blob');
    blob = body.blob;
  } catch {
    zeroize(prfOutput);
    if (notReady) throw new PasskeyNotReadyError();
    throw new SyncSignInError('No synced sign-in found for this passkey');
  }

  // Decrypt locally. A blob that does not decrypt cleanly to the record's
  // own pubkey is NEVER returned (and therefore never persisted).
  const kek = deriveKek(prfOutput);
  let dek: Uint8Array | null = null;
  try {
    const record = JSON.parse(blob);
    if (!isValidRecordShape(record)) throw new Error('bad record shape');
    const entry = record.keys.find((k) => k.credentialId === credentialId);
    if (!entry) throw new Error('credential not in record');
    dek = await unwrapDek(b64ToBytes(entry.wrappedDek), b64ToBytes(entry.dekIv), kek);
    const privkeyHex = decryptNsec(record.nsecCiphertext, dek);
    if (getPublicKey(hexToBytes(privkeyHex)) !== record.pubkey) {
      throw new Error('decrypted key does not match record pubkey');
    }
    // The assertion-gated fetch above just renewed the server copy's expiry.
    markRefreshed();
    return { privkeyHex, record };
  } catch (e) {
    throw new SyncSignInError(
      `Could not unlock the synced vault: ${e instanceof Error ? e.message : String(e)}`
    );
  } finally {
    zeroize(kek, dek, prfOutput);
  }
}

/**
 * The whole new-device flow, ONE ceremony: server challenge → discoverable
 * get() (pickPasskey) → the picked passkey's server copy (openSyncedVault).
 * Throws SyncSignInError (or the cancellation DOMException) with NOTHING
 * persisted.
 */
export async function signInWithPasskey(): Promise<SyncSignInResult> {
  if (!browser) throw new SyncSignInError('browser required');
  const challenge = await fetchChallenge().catch(() => {
    throw new SyncSignInError('Could not reach the sign-in service');
  });
  return openSyncedVault(await pickPasskey(challenge));
}

/**
 * Predicate for the signup "Secure your account" step (unit-tested).
 * 'full' only: signup must never render a step that the enrollment
 * ceremony would immediately fail — unsupported browsers get today's
 * signup byte-identical (R4: absent, not disabled).
 */
export function shouldOfferSignupEnrollment(ctx: {
  flagEnabled: boolean;
  support: 'full' | 'no-prf' | 'none';
}): boolean {
  return ctx.flagEnabled && ctx.support === 'full';
}

/**
 * Predicate for the "you can also use your phone" pointer under the signup
 * secure-step button (unit-tested). Strict AND of:
 * - hybridTransport: detectHybridTransport() — the create sheet will
 *   actually offer a cross-device option;
 * - isChromium: Safari is excluded deliberately — its "Other Options" path
 *   targets iPhones that iCloud Keychain already serves locally, and
 *   Safari-as-client hybrid PRF is the broken cell of the support matrix
 *   (manual-tests P2-6c);
 * - isDesktop: on phones the platform authenticator IS the phone — the
 *   pointer is noise.
 */
export function shouldShowHybridPointer(ctx: {
  hybridTransport: boolean;
  isChromium: boolean;
  isDesktop: boolean;
}): boolean {
  return ctx.hybridTransport && ctx.isChromium && ctx.isDesktop;
}

/** Predicate for the LoginOverlay button (unit-tested). */
export function shouldOfferSyncSignIn(ctx: {
  flagEnabled: boolean;
  hasLocalRecord: boolean;
  supported: boolean;
  isAuthenticated: boolean;
}): boolean {
  // A local record means the existing unlock card owns the surface — no
  // network involved; sync sign-in is strictly for record-less devices.
  return ctx.flagEnabled && ctx.supported && !ctx.hasLocalRecord && !ctx.isAuthenticated;
}

/** Persist a fetched record locally — the device becomes a Phase 1 device. */
export function adoptSyncedRecord(record: VaultRecord): void {
  saveVaultRecord(record);
  // The record arrived via sync, so sync is evidently what the user wants
  // on this account; subsequent uploads from this device keep it fresh.
  setSyncEnabled(true);
}

export { isCeremonyCancelled };
