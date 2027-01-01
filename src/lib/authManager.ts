import { browser } from '$app/environment';
import {
  NDKNip07Signer,
  NDKPrivateKeySigner,
  NDKNip46Signer,
  NDKRelaySet,
  NDKSubscriptionCacheUsage,
  type NDKSubscription,
  type NDKUser
} from '@nostr-dev-kit/ndk';
import { nip19, getPublicKey, generateSecretKey } from 'nostr-tools';
import { canSignIn } from './auth/extensionName';
import { checkStoredAccount, guardSigner, noteTabAccount, watchOtherTabs } from './otherTabAccount';
import * as nip44 from 'nostr-tools/nip44';
import * as nip04 from 'nostr-tools/nip04';
import { fetchNip46UserPubkey, sendNip46Rpc } from './nip46Rpc';
import { clearAccountData, clearAccountDataForUserChange } from './sessionCleanup';
import { deleteKept } from './keptChanges';
import { markFreshAccount } from './savedList';
import { Nip44LocalSigner } from './nip44LocalSigner';
import {
  getVaultRecord,
  saveVaultRecord,
  deleteVaultRecord,
  enrollPasskey,
  unlockPasskey,
  openVaultWithPrf,
  isCeremonyCancelled,
  isVaultUnconfirmed,
  clearVaultUnconfirmed,
  countCancelledUnlock
} from './passkeyVault';
import { hexToBytes } from './passkeyVaultCrypto';
import {
  PASSKEY_SYNC_ENABLED,
  PASSKEY_SIGNUP_ENABLED,
  isSyncEnabled,
  setSyncEnabled,
  isUploadPending,
  setUploadPending,
  syncableKeyEntry,
  fetchChallengeSafe,
  uploadVault,
  uploadVaultWithRegistration,
  isServerCopyUnconfirmed,
  setServerCopyUnconfirmed,
  refreshVaultEntry,
  isRefreshDue,
  deleteVaultBlob,
  signInWithPasskey,
  pickPasskey,
  openSyncedVault,
  SyncSignInError,
  type SyncSignInResult
} from './passkeySync';
import type { AssertionWire, VaultRecord } from './passkeyVault';

// Permissions requested in the NIP-46 connect handshake. NDK 2.10's
// blockUntilReady omits the perms param entirely, so permission-enforcing
// signers pre-grant nothing; sending them explicitly lets the signer
// authorize the whole session in one approval.
//
// Deliberately NOT narrowed to per-kind `sign_event:<kind>` scopes.
//
// A 2026-08 security review proposed enumerating the kinds we publish.
// Enumerating them showed why that doesn't work here: the app signs 40+
// distinct kinds (0, 1, 3, 5, 6, 7, 9, 13, 14, 54, 55, 56, 1018, 1059,
// 1068, 1985, 6969, 9000-9021 group admin, 9734, 10000, 10002, 10013,
// 10063, 22242, 23194, 24133, 24242, 27235, 30001, 30003, 30004, 30017,
// 30023, 30078, 30402, 31990, 35000, …), and several call sites choose
// the kind at RUNTIME rather than from a literal:
//
//   publishQueue.ts       event.kind = item.eventData.kind   (any queued kind)
//   comments/postComment  deriveKind(parentEvent, replyTo)   (NIP-22, follows parent)
//   Recipe.svelte         deleteEvent.kind = deleteKind
//   FoodstrFeedOptimized  innerEvent.kind = inner.kind
//
// So the set is open, not closed. An allowlist would be a list of ~40
// entries that still can't cover the dynamic cases, and the failure mode
// is the worst kind: an auto-approving signer silently refuses to sign
// whichever kind we forgot, and publishing breaks with no prompt and no
// error the user can act on.
//
// The scope is broad because the app's signing surface genuinely is. The
// meaningful controls here are elsewhere: signing is only ever triggered
// by explicit user action (publishQueue.ts, zapManager.ts), the
// nostrconnect listener ignores undecryptable or mismatched responses,
// and prompt-per-event signers (Amber's default) keep a human in the loop.
//
// Revisit if NDK/NIP-46 gains a wildcard or category-level scope, or if
// the publish paths are consolidated behind a single kind-declaring API.
const NIP46_CONNECT_PERMS =
  'get_public_key,sign_event,nip04_encrypt,nip04_decrypt,nip44_encrypt,nip44_decrypt';

// localStorage key holding the in-flight ephemeral client key for a
// bunker paste-login. NIP-46 authorizations bind to the client key, so a
// retry with a fresh bunker URI (new single-use secret) can re-authorize
// the SAME client key. Distinct from `nostrcooking_nip46_pending`, which
// belongs to the nostrconnect:// QR flow — do not conflate them.
const NIP46_BUNKER_PENDING_KEY = 'nostrcooking_nip46_bunker_pending';

// How long a pending ephemeral client key may be reused across retries.
const NIP46_BUNKER_PENDING_TTL_MS = 15 * 60 * 1000;

// How long an in-flight nostrconnect:// pairing record stays valid. The
// record holds an ephemeral client private key and the pairing secret,
// so an abandoned pairing must not leave them on the device forever.
const NIP46_PENDING_TTL_MS = 5 * 60 * 1000;

export interface AuthState {
  isAuthenticated: boolean;
  user: NDKUser | null;
  publicKey: string;
  // 'passkey' = an nsec session whose key lives ONLY in memory, restored by
  // unlocking the passkey vault (nostrcooking_vault_v1) instead of plaintext
  // localStorage. Same signer type as 'privateKey' underneath.
  authMethod: 'nip07' | 'privateKey' | 'anonymous' | 'nip46' | 'passkey' | null;
  isLoading: boolean;
  error: string | null;
  // NIP-46 auth-challenge URL surfaced when a popup blocker prevents us
  // from opening the signer's browser-approval window automatically. The
  // bunker modal renders it as a tappable link. Undefined when not pending.
  authChallengeUrl?: string;
}

export interface NIP46ConnectionInfo {
  signerPubkey: string;
  userPubkey: string; // The actual user pubkey (may differ from signerPubkey)
  relays: string[];
  connectionString: string; // Stored for reconnection (secret redacted if present)
  localPrivateKey?: string; // The local ephemeral key used for NIP-46 communication
  // Bunker URI secret, when present. Kept out of `connectionString` (which
  // is redacted for display) but required here so reconnectNIP46 can
  // reconstruct `pubkey#secret` for NDKNip46Signer. Without this the
  // initial pair works but the session fails to restore after reload.
  // No less sensitive than `localPrivateKey`, which is already stored.
  secret?: string;
}

export interface AuthOptions {
  method: 'nip07' | 'privateKey' | 'anonymous' | 'nip46';
  privateKey?: string;
  bunkerConnectionString?: string;
}

/**
 * Thrown by authenticateWithPrivateKey when a passkey vault exists for a
 * DIFFERENT pubkey than the key being logged in. Replacing the vault deletes
 * the wrapped nsec for that other account, so it requires explicit user
 * confirmation (retry with { replaceVault: true }). The message is written
 * for end users so unhandled callers still surface something sane.
 */
export class VaultConflictError extends Error {
  vaultPubkey: string;
  /**
   * Set when the replacing sign-in already ran its ceremony (a passkey
   * picked from the OS list): confirming "Replace saved login?" finishes it
   * without a second prompt.
   */
  resume?: () => Promise<void>;
  constructor(vaultPubkey: string) {
    let label = vaultPubkey;
    try {
      label = `${nip19.npubEncode(vaultPubkey).slice(0, 16)}…`;
    } catch {
      /* keep hex */
    }
    super(
      `This browser has a saved passkey login for another account (${label}). ` +
        `Signing in with a different key will remove that saved login — make sure the other ` +
        `account's key is backed up first.`
    );
    this.name = 'VaultConflictError';
    this.vaultPubkey = vaultPubkey;
  }
}

export class AuthManager {
  private ndk: any;
  private authState: AuthState = {
    isAuthenticated: false,
    user: null,
    publicKey: '',
    authMethod: null,
    isLoading: false,
    error: null
  };

  private listeners: ((state: AuthState) => void)[] = [];
  private nip46Signer: NDKNip46Signer | null = null;
  // The unlock of an unconfirmed vault failed and the vault was removed: the
  // enroll card shows the backup-key message (takeVaultConfirmFailure).
  private vaultConfirmFailed = false;
  // That unlock was cancel-shaped for the second time (or more): the enroll
  // card offers keep-trying / remove (takeVaultCancelChoice).
  private vaultCancelChoice = false;
  // A saved-passkey unlock ended cancel-shaped in this page load. WebAuthn
  // reports "that passkey isn't on this device any more" (deleted from the
  // password manager) exactly like a cancel, so the next attempt lists every
  // passkey instead — the saved one too, if it still exists.
  private unlockCancelledThisLoad = false;
  private nip46ResponseSub: NDKSubscription | null = null;
  // The approved pairing (its local pubkey) now being signed in with, so that
  // the same approval, sent again, doesn't start a second sign-in beside it.
  private completingPairing: string | null = null;
  // Asked for again meanwhile: done once that sign-in has failed.
  private askForApprovalLater = false;
  private stopWatchingPairing: (() => void) | null = null;
  // While postAnonymously has a throwaway signer on ndk.signer: the
  // session's own signer (see getSignerSwap).
  private signerSwap: { signer: unknown; depth: number } | null = null;

  // Settles when the restore of the stored session (started by the
  // constructor) has finished, signed in or not. `$userPublickey` is seeded
  // from localStorage before this, so it can't tell "restoring" from
  // "signed in"; code that needs the signer waits on this instead.
  private restored: Promise<void>;

  constructor(ndk: any) {
    this.ndk = ndk;
    if (browser && typeof window !== 'undefined') watchOtherTabs(window);
    this.restored = this.initializeFromStorage().catch(() => {});
  }

  /** Resolves once the stored session's restore has finished (success or not). Never rejects. */
  whenRestored(): Promise<void> {
    return this.restored;
  }

  // Subscribe to auth state changes
  subscribe(listener: (state: AuthState) => void) {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  // Get current auth state
  getState(): AuthState {
    return { ...this.authState };
  }

  // Update auth state and notify listeners
  private updateState(updates: Partial<AuthState>) {
    this.authState = { ...this.authState, ...updates };

    // A session actually authenticating (restore or interactive sign-in)
    // with a pubkey this device last saw under a different account means
    // the previous account's data is still here without its owner — wipe
    // it BEFORE any listener renders the new session. Restore failures
    // and locked-vault browsing never produce isAuthenticated + publicKey,
    // so they cannot reach this (see sessionCleanup for the gate list).
    if (this.authState.isAuthenticated && this.authState.publicKey) {
      clearAccountDataForUserChange(this.authState.publicKey);
    }
    // Before listeners too: they may start work for this account straight away.
    if (updates.isAuthenticated && this.authState.publicKey) {
      // Signed in: a pairing still waiting for its approval is over.
      this.dropPendingPairing();
      noteTabAccount(this.authState.publicKey);
      guardSigner(this.signerSwap?.signer ?? this.ndk?.signer);
    } else if (updates.publicKey === '') {
      noteTabAccount('');
    }

    this.listeners.forEach((listener) => listener(this.authState));

    // Update NDK instance with new signer if authenticated
    if (this.authState.isAuthenticated && this.authState.publicKey && this.ndk) {
      // The signer should already be set, but ensure NDK is updated
      this.ndk.signer = this.ndk.signer;
    }
  }

  // Resolve the real user pubkey via a NIP-46 get_public_key RPC.
  // See src/lib/nip46Rpc.ts for why NDK's user() is not usable here.
  private async fetchNip46UserPubkey(): Promise<string> {
    if (!this.nip46Signer) throw new Error('NIP-46 signer not initialized');
    return fetchNip46UserPubkey(this.nip46Signer);
  }

  // Initialize authentication from localStorage
  private async initializeFromStorage() {
    if (!browser) return;

    try {
      const storedPublicKey = localStorage.getItem('nostrcooking_loggedInPublicKey');
      const storedPrivateKey = localStorage.getItem('nostrcooking_privateKey');
      const storedAuthMethod = localStorage.getItem('nostrcooking_authMethod');
      const storedNip46 = localStorage.getItem('nostrcooking_nip46');

      // Try to restore NIP-46 connection
      if (storedAuthMethod === 'nip46' && storedNip46 && storedPublicKey) {
        try {
          const nip46Info: NIP46ConnectionInfo = JSON.parse(storedNip46);
          await this.reconnectNIP46(nip46Info);
          checkStoredAccount();
          return;
        } catch (error) {
          console.error('Failed to restore NIP-46 authentication:', error);
          this.clearStorage();
        }
      }

      // One-prompt setup not confirmed yet: start LOCKED like any passkey
      // session (the "Continue as" chip unlocks, and that unlock confirms
      // it). The plaintext key stays as a silent fallback — unlockVault
      // signs in from it if the unlock is cancelled or fails.
      const storedVault = getVaultRecord();
      if (
        storedPrivateKey &&
        storedVault &&
        storedVault.pubkey === storedPublicKey &&
        isVaultUnconfirmed(storedVault)
      ) {
        return;
      }

      if (storedPrivateKey && storedPublicKey) {
        try {
          await this.authenticateWithPrivateKey(storedPrivateKey);
        } catch (error) {
          console.error('Failed to restore authentication:', error);
          // A vault/plaintext pubkey mismatch shouldn't be reachable, but if
          // it ever is (multi-tab race), wiping storage here would destroy a
          // real key. Leave both in place and stay unauthenticated instead.
          if (!(error instanceof VaultConflictError)) {
            this.clearStorage();
          }
        }
      } else if (getVaultRecord()) {
        // Passkey vault present with no plaintext key: the session is LOCKED.
        // Deliberately stay unauthenticated (the app browses anonymously) and
        // let the UI offer "Unlock with passkey" — WebAuthn get() needs a user
        // gesture (Safari requires transient activation), so restore cannot
        // drive the ceremony itself. This is a resting state, not an error:
        // never clearStorage here, a locked vault must survive reloads and
        // cancelled unlocks. Must precede the pubkey-only branch below, which
        // would otherwise attempt a NIP-07 restore (unlock persists
        // nostrcooking_loggedInPublicKey) and wipe storage when none exists.
        return;
      } else if (storedPublicKey) {
        // NIP-07 restore: the extension injects window.nostr at
        // document_idle, which regularly loses the race against this
        // module's init on a cold load — and wiping the session here is
        // what made users "appear logged out until refresh" (the refresh
        // only worked because by then the extension had injected). Wait
        // for the injection before giving up, and on failure keep the
        // stored pubkey so the next load (or an extension appearing)
        // can still restore.
        const injected = await this.waitForNostrExtension();
        try {
          if (!injected) {
            throw new Error('Nostr extension not detected (waited for window.nostr)');
          }
          await this.authenticateWithNIP07({ restoring: true });
        } catch (error) {
          console.error('Failed to restore NIP-07 authentication:', error);
          this.updateState({
            isAuthenticated: false,
            user: null,
            publicKey: '',
            authMethod: null,
            isLoading: false,
            error: error instanceof Error ? error.message : 'Authentication failed'
          });
        }
      }
    } catch (error) {
      console.error('Error during authentication initialization:', error);
      this.clearStorage();
    }
  }

  // Poll briefly for a NIP-07 extension injecting window.nostr. Browser
  // extensions run at document_idle, so on a cold load the app's init
  // often runs first; a couple of seconds covers Alby/nos2x startup
  // without noticeably delaying the logged-out fallback.
  private async waitForNostrExtension(timeoutMs = 5000): Promise<boolean> {
    if (!browser) return false;
    if (window.nostr) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (window.nostr) return true;
    }
    return false;
  }

  // Authenticate with NIP-07 browser extension
  async authenticateWithNIP07({ restoring = false } = {}): Promise<void> {
    this.updateState({ isLoading: true, error: null });

    try {
      if (!browser) {
        throw new Error('Browser environment required');
      }

      if (!window.nostr) {
        throw new Error(
          'Nostr extension not detected. Please install one, such as Sidecar, Coaster or Alby.'
        );
      }
      // Asked when signing in, not of a session that already worked.
      if (!restoring && !canSignIn(window.nostr)) {
        throw new Error(
          "Your Nostr extension doesn't have what Zap Cooking needs to sign you in. Update it, or try Sidecar, Coaster or Alby."
        );
      }

      const signer = new NDKNip07Signer();
      this.ndk.signer = signer;

      const user = await signer.user();
      const publicKey = user.hexpubkey;

      this.updateState({
        isAuthenticated: true,
        user,
        publicKey,
        authMethod: 'nip07',
        isLoading: false,
        error: null
      });

      localStorage.setItem('nostrcooking_loggedInPublicKey', publicKey);
    } catch (error) {
      console.error('NIP-07 authentication failed:', error);
      this.updateState({
        isAuthenticated: false,
        user: null,
        publicKey: '',
        authMethod: null,
        isLoading: false,
        error: error instanceof Error ? error.message : 'Authentication failed'
      });
      throw error;
    }
  }

  // Authenticate with private key.
  //
  // Vault interplay: when a passkey vault exists for the SAME pubkey, the
  // vault is adopted — the key stays memory-only (authMethod 'passkey') and
  // plaintext is never (re)persisted, so pasting your nsec after a cancelled
  // unlock doesn't reopen the XSS hole enrollment closed. A vault for a
  // DIFFERENT pubkey throws VaultConflictError unless opts.replaceVault,
  // which callers may only set after explicit user confirmation.
  async authenticateWithPrivateKey(
    privateKey: string,
    opts?: { replaceVault?: boolean }
  ): Promise<void> {
    this.updateState({ isLoading: true, error: null });

    try {
      if (!browser) {
        throw new Error('Browser environment required');
      }

      let pk = privateKey.trim();

      // Handle nsec1 format - decode to Uint8Array then convert to hex
      if (pk.startsWith('nsec1')) {
        try {
          const decoded = nip19.decode(pk);
          if (decoded.type !== 'nsec') {
            throw new Error('Invalid nsec key format');
          }
          const bytes = decoded.data as Uint8Array;
          pk = Array.from(bytes)
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
        } catch (decodeError) {
          throw new Error('Invalid nsec key - could not decode');
        }
      }

      // Validate hex key format (should be 64 hex characters)
      if (!/^[0-9a-fA-F]{64}$/.test(pk)) {
        throw new Error('Invalid private key format - expected 64 hex characters or nsec1 key');
      }
      pk = pk.toLowerCase();

      // Vault check happens BEFORE any signer/state mutation so a conflict
      // abort leaves both NDK and storage exactly as they were.
      const derivedPubkey = getPublicKey(hexToBytes(pk));
      const vault = getVaultRecord();
      let adoptVault = false;
      if (vault) {
        if (vault.pubkey === derivedPubkey) {
          // An unconfirmed vault (one-prompt enrollment, never decrypted by
          // an unlock) isn't adopted: the session stays an nsec session and
          // keeps its plaintext key until an unlock confirms the vault.
          adoptVault = !isVaultUnconfirmed(vault);
        } else if (opts?.replaceVault) {
          deleteVaultRecord();
        } else {
          throw new VaultConflictError(vault.pubkey);
        }
      }

      const signer = new NDKPrivateKeySigner(pk);
      this.ndk.signer = signer;

      const user = await signer.user();
      const publicKey = user.hexpubkey;

      this.updateState({
        isAuthenticated: true,
        user,
        publicKey,
        authMethod: adoptVault ? 'passkey' : 'privateKey',
        isLoading: false,
        error: null
      });

      localStorage.setItem('nostrcooking_loggedInPublicKey', publicKey);
      if (adoptVault) {
        // Pubkey equality proves the verified vault wraps this same key, so
        // any plaintext copy here is a leftover from an interrupted
        // enrollment (record written, deletion crashed) — removing it
        // completes that verified enrollment rather than violating the
        // "delete only on verified success" rule.
        localStorage.removeItem('nostrcooking_privateKey');
      } else {
        localStorage.setItem('nostrcooking_privateKey', pk);
      }
    } catch (error) {
      console.error('Private key authentication failed:', error);
      this.updateState({
        isAuthenticated: false,
        user: null,
        publicKey: '',
        authMethod: null,
        isLoading: false,
        error: error instanceof Error ? error.message : 'Invalid private key'
      });
      throw error;
    }
  }

  // Parse NIP-46 connection string (bunker:// only - nostrconnect:// is client-generated, not user input)
  parseNIP46ConnectionString(connectionString: string): {
    signerPubkey: string;
    relays: string[];
    secret?: string;
  } {
    const trimmed = connectionString.trim();

    // Reject nostrconnect:// - it contains client pubkey, not signer pubkey
    // nostrconnect:// is what clients generate for signers to scan, not what users paste
    if (trimmed.startsWith('nostrconnect://')) {
      throw new Error(
        'nostrconnect:// URIs are for signers to scan. Please use a bunker:// connection string from your signer app.'
      );
    }

    // Handle bunker:// format: bunker://<remote-signer-pubkey>?relay=<relay>&secret=<secret>
    if (trimmed.startsWith('bunker://')) {
      try {
        const url = new URL(trimmed);
        let signerPubkey = url.hostname || url.pathname.replace('//', '');

        // Handle npub format
        if (signerPubkey.startsWith('npub1')) {
          const decoded = nip19.decode(signerPubkey);
          if (decoded.type !== 'npub') {
            throw new Error('Invalid npub in connection string');
          }
          signerPubkey = decoded.data as string;
        }

        // Validate hex pubkey (64 chars)
        if (!/^[0-9a-fA-F]{64}$/.test(signerPubkey)) {
          throw new Error('Invalid signer pubkey format');
        }

        // Extract relays from query params
        const relays = url.searchParams.getAll('relay');
        if (relays.length === 0) {
          throw new Error('No relay specified in connection string');
        }

        // Extract optional secret
        const secret = url.searchParams.get('secret') || undefined;

        return { signerPubkey, relays, secret };
      } catch (error) {
        if (error instanceof Error && error.message.includes('Invalid')) {
          throw error;
        }
        throw new Error('Invalid bunker connection string format');
      }
    }

    // Handle plain npub with relay hints (npub1... wss://relay1 wss://relay2)
    if (trimmed.startsWith('npub1')) {
      const parts = trimmed.split(/\s+/);
      const npub = parts[0];
      const relays = parts.slice(1).filter((r) => r.startsWith('wss://'));

      try {
        const decoded = nip19.decode(npub);
        if (decoded.type !== 'npub') {
          throw new Error('Invalid npub format');
        }
        const signerPubkey = decoded.data as string;

        if (relays.length === 0) {
          throw new Error('No relay specified. Please add relay URLs after the npub.');
        }

        return { signerPubkey, relays };
      } catch (error) {
        if (error instanceof Error && error.message.includes('Invalid')) {
          throw error;
        }
        throw new Error('Invalid npub format');
      }
    }

    throw new Error('Invalid connection string. Use bunker:// or npub with relay hints.');
  }

  // Authenticate with NIP-46 bunker
  async authenticateWithNIP46(connectionString: string): Promise<void> {
    // Clear any stale auth-challenge link from a prior attempt.
    this.updateState({ isLoading: true, error: null, authChallengeUrl: undefined });

    try {
      if (!browser) {
        throw new Error('Browser environment required');
      }

      console.log('[NIP-46] Parsing connection string...');
      const { signerPubkey, relays, secret } = this.parseNIP46ConnectionString(connectionString);
      console.log('[NIP-46] Signer pubkey:', signerPubkey);
      console.log('[NIP-46] Relays:', relays);

      // Resolve the local ephemeral client key. NIP-46 authorizations are
      // bound to this key, so on retry we reuse a recently-stored key for
      // the same signer: the user can generate a fresh bunker URI (with a
      // new single-use secret) and re-authorize the SAME client without a
      // second identity approval. Only reuse when the signer matches and
      // the stored key is < 15 minutes old; otherwise generate + overwrite.
      let localPrivateKey: string | null = null;
      try {
        const rawPending = localStorage.getItem(NIP46_BUNKER_PENDING_KEY);
        if (rawPending) {
          const pending = JSON.parse(rawPending) as {
            signerPubkey?: string;
            localPrivateKey?: string;
            createdAt?: number;
          };
          const fresh =
            typeof pending.createdAt === 'number' &&
            Date.now() - pending.createdAt < NIP46_BUNKER_PENDING_TTL_MS;
          if (
            pending.signerPubkey === signerPubkey &&
            typeof pending.localPrivateKey === 'string' &&
            /^[0-9a-f]{64}$/i.test(pending.localPrivateKey) &&
            fresh
          ) {
            localPrivateKey = pending.localPrivateKey;
            console.log('[NIP-46] Reusing pending ephemeral client key for retry');
          }
        }
      } catch (e) {
        console.warn('[NIP-46] Could not read pending bunker key:', e);
      }

      if (!localPrivateKey) {
        const localPrivateKeyBytes = generateSecretKey();
        localPrivateKey = Array.from(localPrivateKeyBytes)
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
        localStorage.setItem(
          NIP46_BUNKER_PENDING_KEY,
          JSON.stringify({ signerPubkey, localPrivateKey, createdAt: Date.now() })
        );
      }

      // Create a local signer for the NIP-46 client. NIP-44-aware
      // wrapper: NDK 2.10's NDKPrivateKeySigner is NIP-04-only and the
      // RPC channel inherits its encrypt/decrypt — see Nip44LocalSigner.
      const localSigner = new Nip44LocalSigner(localPrivateKey);

      // Add relays to NDK and connect BEFORE constructing the signer so the
      // scoped RPC relay set (below) references relays already in the pool.
      for (const relay of relays) {
        try {
          this.ndk.addExplicitRelay(relay);
        } catch (e) {
          console.warn('[NIP-46] Failed to add relay:', relay, e);
        }
      }

      console.log('[NIP-46] Connecting NDK...');
      await this.ndk.connect();

      console.log('[NIP-46] Creating NIP-46 signer...');

      // Create the NIP-46 signer.
      // If bunker URI includes `secret`, NDK expects `pubkey#secret` token for connect.
      const signerToken = secret ? `${signerPubkey}#${secret}` : signerPubkey;
      this.nip46Signer = new NDKNip46Signer(this.ndk, signerToken, localSigner);

      // Scope the RPC relay set to the bunker's relays. In the bunker-token
      // construction path NDK leaves rpc.relaySet undefined, so NIP-46 RPC
      // traffic would otherwise publish/subscribe against the entire pool.
      (this.nip46Signer as any).rpc.relaySet = NDKRelaySet.fromRelayUrls(relays, this.ndk);

      // Handle auth-challenge (nsec.app-style browser approval). NDK emits
      // 'authUrl' on the rpc instance (with the URL as the event arg) when a
      // signer responds result:"auth_url". We bypass blockUntilReady, which
      // is what normally bridges this event, so listen on rpc directly. This
      // MUST be attached before connect is sent.
      //
      // authUrlSeen tags the human-in-the-loop case: once an auth challenge
      // is issued, a subsequent connect timeout means the signer is alive
      // and waiting on the user (not unreachable), so the timeout message
      // and retry guidance differ (see below).
      let authUrlSeen = false;
      (this.nip46Signer as any).rpc.on('authUrl', (url: string) => {
        console.log('[NIP-46] auth challenge:', url);
        // The URL comes from the remote signer's response — untrusted input.
        // Only accept http(s) so a malicious/compromised signer cannot smuggle
        // a javascript:/data: (or other-scheme) URL into window.open() or the
        // modal's <a href>, which would be an XSS/phishing vector.
        let safeUrl: string | null = null;
        try {
          const parsed = new URL(url);
          if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
            safeUrl = parsed.href;
          }
        } catch {
          /* not a parseable URL */
        }
        if (!safeUrl) {
          console.warn('[NIP-46] Ignoring auth challenge with unsupported URL:', url);
          return;
        }
        authUrlSeen = true;
        let popup: Window | null = null;
        try {
          // Not using the `noopener` window feature: it forces window.open to
          // return null even on success, which would defeat the popup-blocked
          // detection below. Instead sever `opener` on the returned handle to
          // block reverse-tabnabbing. The manual <a> fallback in the modal
          // carries rel="noopener noreferrer".
          popup = window.open(safeUrl, '_blank', 'width=420,height=640');
          if (popup) {
            try {
              popup.opener = null;
            } catch {
              /* cross-origin after navigation — best effort */
            }
          }
        } catch (e) {
          console.warn('[NIP-46] window.open threw:', e);
        }
        if (!popup) {
          // Popup blocked — surface the URL so the user can tap it manually.
          this.updateState({ authChallengeUrl: safeUrl });
        }
      });

      // Set the signer on NDK before driving the handshake.
      this.ndk.signer = this.nip46Signer;

      // Arm the kind-24133 response subscription. startListening() arms it
      // the moment ndk.subscribe is called; its promise only resolves on
      // EOSE. With the RPC relay set scoped to the bunker's relays, a single
      // slow/unreachable relay could hang that EOSE forever — so race a
      // timeout and proceed, since the listener is live regardless of EOSE.
      // (Trading the old silent failure for a silent hang would be no fix.)
      try {
        const listenTimeout = new Promise<void>((resolve) => setTimeout(resolve, 10000));
        await Promise.race([(this.nip46Signer as any).startListening(), listenTimeout]);
      } catch (e) {
        console.warn('[NIP-46] startListening error (continuing, listener is live):', e);
      }

      console.log('[NIP-46] Sending connect handshake...');

      // Explicit connect RPC with perms. Accept 'ack', or the echoed secret
      // (spec-compliant for some signers) but ONLY when a secret was sent —
      // otherwise an unexpected echo could pass as a false positive. Any
      // other outcome fails the auth with actionable guidance; we no longer
      // proceed to get_public_key on a failed/absent connect (which is what
      // produced the "get_public_key: no permission" error).
      let ack: string;
      try {
        // 60s: human-in-the-loop approval (popup or browser tab) is tight in
        // 30s even without a popup blocker. Still a bounded wait.
        ack = await sendNip46Rpc(
          this.nip46Signer,
          'connect',
          [signerPubkey, secret ?? '', NIP46_CONNECT_PERMS],
          60000
        );
      } catch (e) {
        const raw = e instanceof Error ? e.message : String(e);
        if (/timed out/i.test(raw)) {
          // If an auth challenge was issued, the signer is alive and waiting
          // on the user — NDK's re-armed handler would deliver a late ack,
          // but our timer has already rejected. The persisted client key
          // means the now-granted authorization carries over, so a plain
          // retry (tap Connect again) succeeds.
          if (authUrlSeen) {
            throw new Error(
              `Approval pending — finish approving in your signer, then tap Connect again. (${raw})`
            );
          }
          throw new Error(
            `Bunker didn't respond. Check that your signer app is open and online. (${raw})`
          );
        }
        throw new Error(
          `Connect was rejected. Bunker secrets are single-use — generate a fresh bunker URI in your signer app and try again. (${raw})`
        );
      }

      const connectOk = ack === 'ack' || (secret !== undefined && ack === secret);
      if (!connectOk) {
        throw new Error(
          `Connect was rejected. Bunker secrets are single-use — generate a fresh bunker URI in your signer app and try again. (unexpected connect response: ${JSON.stringify(ack)})`
        );
      }
      console.log('[NIP-46] Connect acknowledged');

      console.log('[NIP-46] Getting user pubkey via get_public_key...');

      // Per NIP-46: client MUST call get_public_key to learn user-pubkey.
      // See fetchNip46UserPubkey — NDK's user() returns the signer
      // service pubkey synchronously, not the user identity. No silent
      // fallback to signer pubkey: if the RPC fails we fail the auth
      // rather than log the session in as the signer service.
      const userPubkey = await this.fetchNip46UserPubkey();
      const user = this.ndk.getUser({ pubkey: userPubkey });
      this.bindUserToSigner(user);

      console.log('[NIP-46] Signer pubkey:', signerPubkey);
      console.log('[NIP-46] User pubkey (from get_public_key):', userPubkey);
      if (signerPubkey !== userPubkey) {
        console.log(
          '[NIP-46] Note: signer pubkey differs from user pubkey (this is valid per spec)'
        );
      }

      this.updateState({
        isAuthenticated: true,
        user,
        publicKey: userPubkey,
        authMethod: 'nip46',
        isLoading: false,
        error: null,
        authChallengeUrl: undefined
      });

      // Store connection info for reconnection (redact secret for security)
      const redactedConnectionString = secret
        ? connectionString.replace(secret, '***REDACTED***')
        : connectionString;

      const nip46Info: NIP46ConnectionInfo = {
        signerPubkey,
        userPubkey, // Store the actual user pubkey separately
        relays,
        connectionString: redactedConnectionString,
        localPrivateKey, // Store to reconnect without re-pairing
        secret // Retained separately from the redacted connectionString for reconnect
      };

      localStorage.setItem('nostrcooking_loggedInPublicKey', userPubkey);
      localStorage.setItem('nostrcooking_authMethod', 'nip46');
      // Accepted risk (2026-08 security review): `secret` and
      // `localPrivateKey` inside nip46Info are persisted in plaintext.
      // They are required for session restore — removing them would force
      // a manual bunker-URI re-paste on every reload, and wrapping them is
      // chicken-and-egg: the only signer able to unwrap an envelope IS
      // this bunker session, which isn't alive until after these values
      // are read back. Local-device compromise (the threat encrypt-to-self
      // mitigates elsewhere) also compromises the session regardless,
      // since the bunker connection itself is enough to request
      // signatures.
      localStorage.setItem('nostrcooking_nip46', JSON.stringify(nip46Info));
      // Success supersedes the pending ephemeral key (now persisted in
      // nostrcooking_nip46 for reconnect). On FAILURE we deliberately keep
      // it, so a retry with a fresh bunker URI reuses this authorized key.
      localStorage.removeItem(NIP46_BUNKER_PENDING_KEY);
    } catch (error) {
      console.error('[NIP-46] Authentication failed:', error);
      this.nip46Signer = null;
      // Also drop the abandoned signer from NDK. We set this.ndk.signer to the
      // bunker signer before the handshake, so on failure it would otherwise
      // dangle and let later app code sign through a stale/unauthorized signer
      // while AuthState reports unauthenticated.
      this.ndk.signer = null;
      this.updateState({
        isAuthenticated: false,
        user: null,
        publicKey: '',
        authMethod: null,
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to connect to bunker'
      });
      throw error;
    }
  }

  // Reconnect to NIP-46 bunker using stored info
  private async reconnectNIP46(nip46Info: NIP46ConnectionInfo): Promise<void> {
    this.updateState({ isLoading: true, error: null });

    try {
      console.log('[NIP-46] Reconnecting to bunker...');

      // Use stored local private key if available. NIP-44-aware wrapper —
      // see Nip44LocalSigner for why NDKPrivateKeySigner alone hangs on
      // spec-compliant signers.
      let localSigner: Nip44LocalSigner;
      if (nip46Info.localPrivateKey) {
        localSigner = new Nip44LocalSigner(nip46Info.localPrivateKey);
      } else {
        // Generate new ephemeral key (will need re-pairing)
        const localPrivateKeyBytes = generateSecretKey();
        const localPrivateKey = Array.from(localPrivateKeyBytes)
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
        localSigner = new Nip44LocalSigner(localPrivateKey);
      }

      // Add relays first
      for (const relay of nip46Info.relays) {
        try {
          this.ndk.addExplicitRelay(relay);
        } catch (e) {
          console.warn('[NIP-46] Failed to add relay:', relay, e);
        }
      }

      console.log('[NIP-46] Connecting NDK...');
      await this.ndk.connect();

      // Create the NIP-46 signer. Reconstruct `pubkey#secret` if the
      // original bunker URI carried a secret — NDK uses the token as-is
      // for the connect RPC, so dropping the secret here silently breaks
      // the session restore for secret-based bunkers.
      const signerToken = nip46Info.secret
        ? `${nip46Info.signerPubkey}#${nip46Info.secret}`
        : nip46Info.signerPubkey;
      this.nip46Signer = new NDKNip46Signer(this.ndk, signerToken, localSigner);

      // Scope the RPC relay set to the bunker's relays, matching the
      // paste-login path. Without this NDK leaves rpc.relaySet undefined
      // and NIP-46 traffic — including the encrypted RPC to the signer —
      // is published and subscribed across the ENTIRE relay pool, telling
      // every connected relay that this user has a bunker session and
      // handing them its metadata.
      if (nip46Info.relays?.length) {
        (this.nip46Signer as any).rpc.relaySet = NDKRelaySet.fromRelayUrls(
          nip46Info.relays,
          this.ndk
        );
      }

      // Set the signer on NDK BEFORE blockUntilReady
      this.ndk.signer = this.nip46Signer;

      // Try to establish session with timeout
      console.log('[NIP-46] Attempting to establish session on reconnect (15s timeout)...');
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('Bunker reconnection timeout')), 15000);
        });
        await Promise.race([this.nip46Signer.blockUntilReady(), timeoutPromise]);
        console.log('[NIP-46] Reconnection session established successfully!');
      } catch (e) {
        console.warn('[NIP-46] Reconnection session establishment failed or timed out:', e);
        // Still proceed - might work anyway, or will fail on actual sign attempt
      }

      // Re-verify the user pubkey via a real get_public_key RPC so a stored
      // value that was ever wrong (e.g. pre-fix sessions that recorded the
      // signer pubkey) gets corrected on next login. If the RPC fails, fall
      // back to the stored value — a previously-fetched correct pubkey is
      // better than failing the reconnect.
      let userPubkey = nip46Info.userPubkey;
      try {
        console.log('[NIP-46] Fetching actual user pubkey via get_public_key...');
        const actualUserPubkey = await this.fetchNip46UserPubkey();
        console.log('[NIP-46] Signer pubkey:', nip46Info.signerPubkey);
        console.log('[NIP-46] Stored user pubkey:', userPubkey);
        console.log('[NIP-46] Actual user pubkey (from get_public_key):', actualUserPubkey);

        userPubkey = actualUserPubkey;

        if (nip46Info.userPubkey && nip46Info.userPubkey !== actualUserPubkey) {
          console.warn(
            '[NIP-46] Stored user pubkey differs from actual user pubkey — updating stored value'
          );
          nip46Info.userPubkey = actualUserPubkey;
          localStorage.setItem('nostrcooking_nip46', JSON.stringify(nip46Info));
          localStorage.setItem('nostrcooking_loggedInPublicKey', actualUserPubkey);
        }
      } catch (e) {
        console.warn('[NIP-46] Could not get user pubkey from signer, using stored value:', e);
      }

      const user = this.ndk.getUser({ pubkey: userPubkey });
      this.bindUserToSigner(user);

      console.log('[NIP-46] Reconnected as user:', userPubkey);

      this.updateState({
        isAuthenticated: true,
        user,
        publicKey: userPubkey,
        authMethod: 'nip46',
        isLoading: false,
        error: null
      });
    } catch (error) {
      console.error('[NIP-46] Reconnection failed:', error);
      this.nip46Signer = null;
      // Same stale-signer hazard as authenticateWithNIP46: the signer was
      // assigned to NDK before the handshake, so drop it here to keep NDK
      // consistent with the unauthenticated state.
      this.ndk.signer = null;

      // Don't clear storage immediately - user might want to retry
      this.updateState({
        isAuthenticated: false,
        user: null,
        publicKey: '',
        authMethod: null,
        isLoading: false,
        error: 'Bunker not reachable. Please check your connection or reconnect.'
      });

      throw error;
    }
  }

  // Get NIP-46 connection info (for display in settings)
  getNIP46Info(): NIP46ConnectionInfo | null {
    if (!browser) return null;
    const stored = localStorage.getItem('nostrcooking_nip46');
    if (!stored) return null;
    try {
      return JSON.parse(stored);
    } catch {
      return null;
    }
  }

  // Disconnect NIP-46 bunker
  async disconnectNIP46(): Promise<void> {
    const pubkey = this.signedInPubkey();
    this.nip46Signer = null;
    this.ndk.signer = null;

    this.updateState({
      isAuthenticated: false,
      user: null,
      publicKey: '',
      authMethod: null,
      isLoading: false,
      error: null,
      authChallengeUrl: undefined
    });

    this.clearStorage();
    await clearAccountData(pubkey);
  }

  // ============================================================
  // Universal NIP-46 Pairing (for "Open Amber" flow on mobile)
  // ============================================================

  // Generate a random secret for NIP-46 nostrconnect:// flow
  private generateSecret(): string {
    const array = new Uint8Array(16);
    crypto.getRandomValues(array);
    return Array.from(array)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  // Start universal NIP-46 pairing - generates nostrconnect:// URI
  async startNip46PairingUniversal(): Promise<{ uri: string; relays: string[] }> {
    if (!browser) {
      throw new Error('Browser environment required');
    }

    console.log('[NIP-46] Starting universal pairing...');

    // Generate ephemeral local keypair
    const localPrivateKeyBytes = generateSecretKey();
    const localPrivateKey = Array.from(localPrivateKeyBytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const localPubkey = getPublicKey(localPrivateKeyBytes);

    // Generate secret for connection validation (required by NIP-46)
    const secret = this.generateSecret();

    // Choose relays - use NDK's existing relays or defaults
    let relays: string[] = [];
    if (this.ndk.pool && this.ndk.pool.relays && this.ndk.pool.relays.size > 0) {
      relays = Array.from(this.ndk.pool.relays.keys()) as string[];
    }
    if (relays.length === 0) {
      relays = ['wss://relay.nostr.net', 'wss://nos.lol'];
    }

    // Store pending pairing info including secret for validation
    const pendingInfo = {
      localPrivateKey,
      localPubkey,
      relays,
      secret, // Store secret to validate in connect response
      startedAt: Date.now()
    };
    localStorage.setItem('nostrcooking_nip46_pending', JSON.stringify(pendingInfo));

    // Build nostrconnect:// URI per NIP-46 spec
    // Format: nostrconnect://<client-pubkey>?relay=<relay>&secret=<secret>&name=<name>&url=<url>
    const params = new URLSearchParams();
    relays.forEach((r) => params.append('relay', r));
    params.set('secret', secret);
    params.set('name', 'Zap Cooking');
    params.set('url', 'https://zap.cooking');
    // Optional: request specific permissions
    // params.set('perms', 'sign_event:30023,sign_event:1,sign_event:7');

    const uri = `nostrconnect://${localPubkey}?${params.toString()}`;

    console.log('[NIP-46] Generated nostrconnect URI');
    console.log('[NIP-46] Local pubkey:', localPubkey);
    console.log('[NIP-46] Secret generated for validation');

    // Ensure NDK has relays and is connected
    for (const relay of relays) {
      try {
        this.ndk.addExplicitRelay(relay);
      } catch (e) {
        console.warn('[NIP-46] Failed to add relay:', relay, e);
      }
    }

    await this.ndk.connect();

    // Start listening for NIP-46 responses immediately
    // This handles the case where user approves and returns before app is backgrounded
    console.log('[NIP-46] Starting to listen for signer responses...');
    if (this.isPendingPairing(localPubkey)) this.startNip46ResponseListener(localPubkey);

    // Watchdog: re-arm listener once shortly after startup to avoid missed initial relay subscription races.
    setTimeout(() => {
      if (this.hasPendingNip46Pairing() && !this.authState.isAuthenticated) {
        console.log('[NIP-46] Re-arming response listener after startup...');
        this.restartNip46ListenerIfPending().catch((e) => {
          console.warn('[NIP-46] Listener re-arm failed:', e);
        });
      }
    }, 2000);

    return { uri, relays };
  }

  // Decrypt a NIP-46 connect-response payload. Tries NIP-44 first
  // (current spec) then falls back to NIP-04 — older signers (and
  // some bunker servers that mirror the request format) still publish
  // their connect-response in NIP-04. Async because `nostr-tools/nip04`
  // exposes `decrypt` as a Promise.
  private async decryptNip44(
    ciphertext: string,
    senderPubkey: string,
    recipientPrivateKey: string
  ): Promise<string> {
    const privateKeyBytes = new Uint8Array(
      recipientPrivateKey.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16))
    );

    try {
      const conversationKey = nip44.v2.utils.getConversationKey(privateKeyBytes, senderPubkey);
      return nip44.v2.decrypt(ciphertext, conversationKey);
    } catch (nip44Error) {
      try {
        return await nip04.decrypt(recipientPrivateKey, senderPubkey, ciphertext);
      } catch {
        console.error(
          '[NIP-46] Failed to decrypt response with NIP-44 or NIP-04:',
          nip44Error
        );
        throw new Error('Failed to decrypt response');
      }
    }
  }

  /**
   * Ask the relays for the approval again. Someone approves in another app, and
   * a phone may close this page's connections meanwhile; NDK connects again but
   * doesn't repeat the request.
   */
  private askForApproval(): void {
    const pending = this.getPendingNip46Info();
    if (!pending || this.authState.isAuthenticated) {
      this.stopWatchingPairing?.();
      return;
    }
    if (this.completingPairing === pending.localPubkey) {
      this.askForApprovalLater = true;
      return;
    }
    this.startNip46ResponseListener(pending.localPubkey);
  }

  /** While a pairing waits: ask again when the page is shown, and when a relay is back. */
  private watchPairing(): void {
    if (this.stopWatchingPairing || typeof document === 'undefined') return;
    const pool = this.ndk.pool;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onShown = () => {
      if (document.hidden) return;
      if (!this.hasPendingNip46Pairing()) return this.stopWatchingPairing?.();
      this.restartNip46ListenerIfPending().catch((e) => {
        console.warn('[NIP-46] Asking for the approval again failed:', e);
      });
    };
    // Several relays come back at about the same time: one request for all.
    const onRelay = () => {
      clearTimeout(timer);
      timer = setTimeout(() => this.askForApproval(), 300);
    };
    document.addEventListener('visibilitychange', onShown);
    pool?.on?.('relay:connect', onRelay);
    this.stopWatchingPairing = () => {
      this.stopWatchingPairing = null;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onShown);
      pool?.off?.('relay:connect', onRelay);
    };
  }

  // Start listening for NIP-46 responses (used by both initial pairing and resume)
  private startNip46ResponseListener(localPubkey: string): void {
    this.watchPairing();
    // Ensure only one active listener exists at a time.
    if (this.nip46ResponseSub) {
      this.nip46ResponseSub.stop();
      this.nip46ResponseSub = null;
    }

    // Listen for NIP-46 events (kind 24133) addressed to our local pubkey
    const filter = {
      kinds: [24133],
      '#p': [localPubkey],
      since: Math.floor((Date.now() - 5 * 60 * 1000) / 1000)
    };

    console.log('[NIP-46] Subscribing to events for:', localPubkey);
    const sub = this.ndk.subscribe(filter, {
      closeOnEose: false,
      groupable: false,
      cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY
    });
    this.nip46ResponseSub = sub;

    sub.on('event', async (event: any) => {
      console.log('[NIP-46] Received NIP-46 event from:', event.pubkey);

      // Prevent duplicate processing
      if (this.completingPairing === localPubkey) {
        console.log('[NIP-46] Already processing a pairing, ignoring duplicate event');
        return;
      }

      // The event.pubkey is the signer's pubkey
      const signerPubkey = event.pubkey;

      // Get pending info to validate secret
      const pendingInfo = this.getPendingNip46Info();
      if (!pendingInfo) {
        console.log('[NIP-46] No pending pairing info, ignoring event');
        return;
      }

      // Decrypt and validate the response per NIP-46 spec. An
      // undecryptable or unparseable event MUST be ignored — otherwise
      // any unrelated kind:24133 event tagged #p=localPubkey becomes a
      // trigger to call completeNip46PairingWithSignerPubkey() with an
      // arbitrary pubkey, which generates noise at best and enables
      // spoofed pairing attempts at worst.
      let response: { id?: string; method?: string; result?: unknown; error?: string };
      try {
        const decrypted = await this.decryptNip44(
          event.content,
          signerPubkey,
          pendingInfo.localPrivateKey
        );
        response = JSON.parse(decrypted);
      } catch (e) {
        console.warn('[NIP-46] Ignoring event that failed to decrypt/parse:', e);
        return;
      }

      console.log('[NIP-46] Decrypted response:', {
        id: response.id,
        method: response.method,
        hasResult: !!response.result,
        hasError: !!response.error
      });

      if (response.error) {
        console.error('[NIP-46] Signer returned error:', response.error);
        return;
      }

      // Skip non-connect responses outright (get_public_key, sign_event,
      // etc.). NDK's own signer handles those.
      if (response.method && response.method !== 'connect') {
        console.log(
          '[NIP-46] Response is for method:',
          response.method,
          '- not a connect response, skipping pairing'
        );
        return;
      }

      // Per NIP-46 the answer to a link made here is that link's secret. (A
      // pasted bunker:// link is the other way round: authenticateWithNIP46.)
      if (!pendingInfo.secret || response.result !== pendingInfo.secret) {
        console.warn('[NIP-46] Connect response did not match this pairing, ignoring');
        return;
      }
      console.log('[NIP-46] Secret validated successfully');

      // Several stored answers can arrive together and all pass the check above. Only
      // one may sign in.
      if (this.completingPairing === localPubkey) return;
      // Decrypting took a moment: the pairing may have ended meanwhile.
      if (!this.isPendingPairing(localPubkey)) return;

      try {
        this.completingPairing = localPubkey;
        await this.completeNip46PairingWithSignerPubkey(signerPubkey);
        console.log('[NIP-46] Pairing completed successfully, stopping listener');
        sub.stop();
        if (this.nip46ResponseSub === sub) {
          this.nip46ResponseSub = null;
        }
      } catch (e) {
        const errorMsg = e instanceof Error ? e.message : String(e);
        if (errorMsg.includes('No pending NIP-46 pairing found')) {
          // Already completed, stop listening
          console.log('[NIP-46] Pairing already completed, stopping listener');
          sub.stop();
          if (this.nip46ResponseSub === sub) {
            this.nip46ResponseSub = null;
          }
        } else {
          console.error('[NIP-46] Failed to complete pairing from event:', e);
        }
      } finally {
        if (this.completingPairing === localPubkey) this.completingPairing = null;
        if (this.askForApprovalLater) {
          this.askForApprovalLater = false;
          this.askForApproval();
        }
      }
    });

    sub.on('close', () => {
      if (this.nip46ResponseSub === sub) {
        this.nip46ResponseSub = null;
      }
    });

    console.log('[NIP-46] Response listener started');
  }

  /**
   * Read the pending pairing record, dropping it if it has expired.
   *
   * The record holds an ephemeral client private key and the pairing
   * secret. An abandoned pairing (user closed the signer app, never
   * approved) must not leave that material on the device indefinitely,
   * so every read enforces the TTL and deletes what it rejects.
   */
  private readPendingNip46(): {
    localPrivateKey: string;
    localPubkey: string;
    relays: string[];
    secret: string;
    startedAt?: number;
  } | null {
    if (!browser) return null;
    const pending = localStorage.getItem('nostrcooking_nip46_pending');
    if (!pending) return null;

    try {
      const info = JSON.parse(pending);
      // Treat a missing/!finite startedAt as expired — an undated record
      // has no bound, and comparisons against it are NaN (never > TTL).
      const startedAt = Number(info?.startedAt);
      if (!Number.isFinite(startedAt) || Date.now() - startedAt > NIP46_PENDING_TTL_MS) {
        localStorage.removeItem('nostrcooking_nip46_pending');
        return null;
      }
      return info;
    } catch {
      // Corrupt record — it can never be used, so don't leave it behind.
      localStorage.removeItem('nostrcooking_nip46_pending');
      return null;
    }
  }

  /**
   * Is this the pairing still being waited for? It isn't once another one was
   * started, someone signed in another way, or signed out, in any tab. Doesn't
   * mind its age: one approved in time may finish a little late.
   */
  private isPendingPairing(localPubkey: string): boolean {
    try {
      const pending = JSON.parse(localStorage.getItem('nostrcooking_nip46_pending') ?? 'null');
      return pending?.localPubkey === localPubkey;
    } catch {
      return false;
    }
  }

  /** Forget the pairing that waits for approval, and stop listening for it. */
  private dropPendingPairing(): void {
    if (!browser) return;
    this.nip46ResponseSub?.stop();
    this.nip46ResponseSub = null;
    localStorage.removeItem('nostrcooking_nip46_pending');
  }

  // Check if there's a pending NIP-46 pairing
  hasPendingNip46Pairing(): boolean {
    return this.readPendingNip46() !== null;
  }

  // Get pending pairing info
  getPendingNip46Info(): {
    localPrivateKey: string;
    localPubkey: string;
    relays: string[];
    secret: string;
  } | null {
    return this.readPendingNip46();
  }

  // Complete NIP-46 pairing with the signer's pubkey
  async completeNip46PairingWithSignerPubkey(signerPubkey: string): Promise<void> {
    console.log('[NIP-46] Completing pairing with signer:', signerPubkey);

    // Check if already authenticated with this signer first (before checking pending)
    const currentAuth = this.getState();
    if (currentAuth.isAuthenticated && currentAuth.authMethod === 'nip46') {
      const storedNip46 = localStorage.getItem('nostrcooking_nip46');
      if (storedNip46) {
        try {
          const nip46Info = JSON.parse(storedNip46);
          if (nip46Info.signerPubkey === signerPubkey) {
            console.log(
              '[NIP-46] Already authenticated with this signer, ignoring duplicate event'
            );
            return; // Already paired, just return silently
          }
        } catch (e) {
          // Invalid stored data, continue with pairing
        }
      }
    }

    const pendingInfo = this.getPendingNip46Info();
    if (!pendingInfo) {
      throw new Error('No pending NIP-46 pairing found');
    }

    this.updateState({ isLoading: true, error: null });

    try {
      // NIP-44-aware local signer — see Nip44LocalSigner.
      const localSigner = new Nip44LocalSigner(pendingInfo.localPrivateKey);

      for (const relay of pendingInfo.relays) {
        try {
          this.ndk.addExplicitRelay(relay);
        } catch (e) {
          console.warn('[NIP-46] Failed to add relay:', relay, e);
        }
      }

      console.log('[NIP-46] Connecting NDK...');
      await this.ndk.connect();

      console.log('[NIP-46] Creating NIP-46 signer...');
      const signerToken = pendingInfo.secret ? `${signerPubkey}#${pendingInfo.secret}` : signerPubkey;
      // Not the session's signer until this has worked: someone may be signed
      // in, or sign in another way meanwhile, and keeps theirs.
      const signer = new NDKNip46Signer(this.ndk, signerToken, localSigner);

      // Same relay scoping as the other two construction paths — see the
      // comment in authenticateWithNIP46.
      if (pendingInfo.relays?.length) {
        (signer as any).rpc.relaySet = NDKRelaySet.fromRelayUrls(
          pendingInfo.relays,
          this.ndk
        );
      }

      // Try to establish session first so we can get user pubkey
      console.log('[NIP-46] Attempting to establish NIP-46 session (15s timeout)...');
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('Session establishment timeout')), 15000);
        });
        await Promise.race([signer.blockUntilReady(), timeoutPromise]);
        console.log('[NIP-46] Session established successfully!');
      } catch (e) {
        console.warn(
          '[NIP-46] Session establishment timed out, will still try to get user pubkey:',
          e
        );
      }

      // Per NIP-46: client MUST call get_public_key to learn user-pubkey.
      // Even if blockUntilReady timed out the RPC listener is still live,
      // so get_public_key can still succeed. No silent fallback to signer
      // pubkey — if we can't learn the user's identity we fail the auth
      // rather than log the session in as the signer service.
      console.log('[NIP-46] Calling get_public_key to get actual user pubkey...');
      const userPubkey = await fetchNip46UserPubkey(signer);
      console.log('[NIP-46] Got user pubkey via get_public_key:', userPubkey);
      console.log('[NIP-46] Signer pubkey:', signerPubkey);
      if (signerPubkey !== userPubkey) {
        console.log(
          '[NIP-46] Note: signer pubkey differs from user pubkey (this is valid per spec)'
        );
      }

      // Nothing below waits, so this holds until the session is saved.
      if (!this.isPendingPairing(pendingInfo.localPubkey)) {
        throw new Error('No pending NIP-46 pairing found');
      }

      const user = this.ndk.getUser({ pubkey: userPubkey });
      this.nip46Signer = signer;
      this.bindUserToSigner(user);
      this.ndk.signer = signer;

      const nip46Info: NIP46ConnectionInfo = {
        signerPubkey,
        userPubkey, // Store the actual user pubkey separately
        relays: pendingInfo.relays,
        connectionString: `bunker://${signerPubkey}?${pendingInfo.relays.map((r) => `relay=${encodeURIComponent(r)}`).join('&')}`,
        localPrivateKey: pendingInfo.localPrivateKey
      };

      localStorage.setItem('nostrcooking_loggedInPublicKey', userPubkey);
      localStorage.setItem('nostrcooking_authMethod', 'nip46');
      localStorage.setItem('nostrcooking_nip46', JSON.stringify(nip46Info));

      console.log('[NIP-46] Auth info saved, authenticated as user:', userPubkey);

      // Update state to show user as logged in
      this.updateState({
        isAuthenticated: true,
        user,
        publicKey: userPubkey,
        authMethod: 'nip46',
        isLoading: false,
        error: null
      });
    } catch (error) {
      console.error('[NIP-46] Pairing failed:', error);
      // Whoever is signed in stays signed in. A pairing that was already over
      // has nothing to tell them either.
      if (this.isPendingPairing(pendingInfo.localPubkey)) {
        this.updateState({
          isLoading: false,
          error: error instanceof Error ? error.message : 'Failed to complete pairing'
        });
      } else if (this.authState.isLoading) {
        this.updateState({ isLoading: false });
      }
      throw error;
    }
  }

  // Restart NIP-46 listener if there's a pending pairing
  async restartNip46ListenerIfPending(): Promise<void> {
    if (!this.hasPendingNip46Pairing()) {
      console.log('[NIP-46] No pending pairing to restart');
      return;
    }

    const pendingInfo = this.getPendingNip46Info();
    if (!pendingInfo) return;

    console.log('[NIP-46] Restarting listener for pending pairing...');

    // Ensure relays are connected
    for (const relay of pendingInfo.relays) {
      try {
        this.ndk.addExplicitRelay(relay);
      } catch (e) {
        console.warn('[NIP-46] Failed to add relay:', relay, e);
      }
    }

    await this.ndk.connect();

    // The pairing may have been replaced or finished meanwhile.
    this.askForApproval();
  }

  /**
   * Bind the authenticated user onto the NIP-46 signer and NDK.
   *
   * NDKNip46Signer.user() returns its `remoteUser`, which it initializes to the
   * SIGNER pubkey in the constructor and never updates — not even after a
   * successful connect. For bunkers whose signer pubkey differs from the user
   * pubkey (e.g. Primal remote signing), every event we sign would otherwise be
   * stamped (via NDKEvent.toNostrEvent → signer.user()) with the signer's
   * pubkey while the bunker signs with the user's key — producing an event
   * whose signature fails verification. That silently breaks relay NIP-42 auth,
   * NIP-98 uploads (nostr.build 401), notes, reactions — everything.
   *
   * Point the signer's reported user at the real user. `remotePubkey` (used to
   * route the signing RPC to the bunker) is intentionally left untouched.
   */
  private bindUserToSigner(user: NDKUser): void {
    if (this.nip46Signer) {
      (this.nip46Signer as unknown as { remoteUser: NDKUser }).remoteUser = user;
    }
    this.ndk.activeUser = user;
  }

  // Ensure NIP-46 signer is ready (call before signing operations)
  async ensureNip46SignerReady(): Promise<boolean> {
    if (!this.nip46Signer) {
      // Try to reconnect if we have stored info
      const nip46Info = this.getNIP46Info();
      if (nip46Info) {
        try {
          await this.reconnectNIP46(nip46Info);
          // After reconnecting, verify it's actually ready
          if (!this.nip46Signer) {
            return false;
          }
          const signer: NDKNip46Signer = this.nip46Signer;
          try {
            // Quick check - try to get user (this will fail if not ready)
            await signer.user();
            return true;
          } catch (e) {
            console.warn('[NIP-46] Signer reconnected but not ready:', e);
            // Try blockUntilReady with short timeout
            try {
              const timeoutPromise = new Promise<never>((_, reject) => {
                setTimeout(() => reject(new Error('Ready check timeout')), 5000);
              });
              await Promise.race([signer.blockUntilReady(), timeoutPromise]);
              console.log('[NIP-46] Signer is now ready');
              return true;
            } catch (e2) {
              console.error('[NIP-46] Signer still not ready after reconnect:', e2);
              return false;
            }
          }
        } catch (e) {
          console.error('[NIP-46] Failed to reconnect:', e);
          return false;
        }
      }
      return false;
    }

    // Signer exists - verify it's actually ready
    const signer = this.nip46Signer;
    if (signer === null) {
      return false;
    }
    try {
      // Quick check - try to get user (this will fail if not ready)
      await signer.user();
      return true;
    } catch (e) {
      console.warn('[NIP-46] Signer exists but not ready, attempting to establish session...');
      // Try blockUntilReady with short timeout
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('Ready check timeout')), 5000);
        });
        await Promise.race([signer.blockUntilReady(), timeoutPromise]);
        console.log('[NIP-46] Signer is now ready');
        return true;
      } catch (e2) {
        console.error('[NIP-46] Signer not ready:', e2);
        return false;
      }
    }
  }

  // Generate new key pair for anonymous posting
  generateAnonymousKey(): { privateKey: string; publicKey: string } {
    const privateKeyBytes = generateSecretKey();
    const privateKey = Array.from(privateKeyBytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const publicKey = getPublicKey(privateKeyBytes);

    return { privateKey, publicKey };
  }

  // Generate new key pair (nsec format)
  generateKeyPair(): { privateKey: Uint8Array; publicKey: string } {
    const privateKey = generateSecretKey();
    const publicKey = getPublicKey(privateKey);
    // A key born in this browser has no lists on any relay yet: its first
    // save may skip the "is there already a Saved list?" network read.
    markFreshAccount(publicKey);

    return { privateKey, publicKey };
  }

  // Post anonymously with ephemeral key
  async postAnonymously(content: string, tags: string[][] = []): Promise<void> {
    const { privateKey } = this.generateAnonymousKey();
    const signer = new NDKPrivateKeySigner(privateKey);

    // Temporarily set signer for this post. The session signer is recorded
    // first (and kept across overlapping posts) so encryptionService never
    // encrypts or decrypts with the throwaway key.
    if (this.signerSwap) this.signerSwap.depth++;
    else this.signerSwap = { signer: this.ndk.signer, depth: 1 };
    const originalSigner = this.signerSwap.signer;
    this.ndk.signer = signer;

    try {
      const event = new (await import('@nostr-dev-kit/ndk')).NDKEvent(this.ndk);
      event.kind = 1;
      event.content = content;
      event.tags = tags;

      // Add NIP-89 client tag
      const { addClientTagToEvent } = await import('./nip89');
      addClientTagToEvent(event);

      await event.publish();
    } finally {
      // Restore original signer once the last overlapping post is done
      if (this.signerSwap && --this.signerSwap.depth === 0) {
        this.ndk.signer = originalSigner;
        this.signerSwap = null;
      }
    }
  }

  // The session's own signer while an anonymous post has a throwaway one on
  // ndk.signer, else null. Synchronous, so a caller that reads it right
  // where it uses the signer has no window for a swap to slip in.
  getSignerSwap(): { signer: unknown } | null {
    return this.signerSwap ? { signer: this.signerSwap.signer } : null;
  }

  // ============================================================
  // Passkey vault (see src/lib/passkeyVault.ts)
  // ============================================================

  // Vault status for UI gating. 'locked' = a record exists but the current
  // session isn't the unlocked vault session (including: not logged in at
  // all, or logged in via another method while someone's vault sits here).
  getVaultStatus(): 'none' | 'locked' | 'unlocked' {
    if (!getVaultRecord()) return 'none';
    return this.authState.isAuthenticated && this.authState.authMethod === 'passkey'
      ? 'unlocked'
      : 'locked';
  }

  // The session's private key, memory-first. Backs the settings nsec reveal
  // for passkey sessions (whose key exists nowhere in storage) and stays
  // compatible with legacy plaintext sessions via the localStorage fallback.
  getSessionPrivateKeyHex(): string | null {
    if (!browser) return null;
    const method = this.authState.authMethod;
    if (method === 'privateKey' || method === 'passkey') {
      // Duck-typed on the value, not the class name — minification mangles
      // constructor names in production builds.
      const hex = (this.ndk?.signer as { privateKey?: string } | null)?.privateKey;
      if (typeof hex === 'string' && /^[0-9a-fA-F]{64}$/.test(hex)) return hex.toLowerCase();
    }
    const stored = localStorage.getItem('nostrcooking_privateKey');
    if (stored && /^[0-9a-fA-F]{64}$/.test(stored)) return stored.toLowerCase();
    return null;
  }

  // Unlock the vault via a passkey ceremony and start the nsec session with
  // the key in memory only. Failure (including user cancel) is NEVER
  // destructive: the record and all storage stay untouched.
  //
  // An UNCONFIRMED vault (one-prompt setup) is confirmed by a successful
  // unlock, which deletes the plaintext key. If the unlock doesn't succeed,
  // the session is restored from the plaintext key instead — never a
  // lockout (see fallBackFromUnconfirmedVault).
  async unlockVault(): Promise<void> {
    if (!browser) throw new Error('Browser environment required');
    const record = getVaultRecord();
    if (!record) throw new Error('No passkey vault found on this device');
    if (this.unlockCancelledThisLoad) return this.signInWithAnyPasskey();
    const unconfirmed = isVaultUnconfirmed(record);

    this.updateState({ isLoading: true, error: null });
    try {
      // With sync on, THIS ceremony can also keep the synced copy alive:
      // fetch a server challenge first so the unlock assertion is
      // redeemable — for a pending upload's PUT, or for the TTL refresh
      // (the 370-day expiry then runs from the last unlock on any device),
      // which is due at most once a day per device. Otherwise the unlock
      // makes no network call. Challenge fetch failure degrades to a
      // normal (offline-capable) unlock. Never a second prompt.
      const serverChallenge = this.isSyncDue(record) ? await fetchChallengeSafe() : null;

      const { privkeyHex, assertion } = await unlockPasskey(
        record,
        serverChallenge ? { serverChallenge } : undefined
      );
      await this.startVaultSession(record, privkeyHex, serverChallenge ? assertion : null);
    } catch (error) {
      if (isCeremonyCancelled(error)) this.unlockCancelledThisLoad = true;
      if (unconfirmed && (await this.fallBackFromUnconfirmedVault(error))) return;
      this.ndk.signer = null;
      this.updateState({
        isAuthenticated: false,
        user: null,
        publicKey: '',
        authMethod: null,
        isLoading: false,
        // A dismissed passkey sheet is a normal outcome, not an error banner.
        error: isCeremonyCancelled(error)
          ? null
          : error instanceof Error
            ? error.message
            : 'Passkey unlock failed'
      });
      throw error;
    }
  }

  // The synced copy wants this unlock's assertion (pending upload or TTL refresh).
  private isSyncDue(record: VaultRecord): boolean {
    return (
      PASSKEY_SYNC_ENABLED &&
      isSyncEnabled() &&
      !!syncableKeyEntry(record) &&
      (isUploadPending() || isRefreshDue() || isServerCopyUnconfirmed())
    );
  }

  // A passkey decrypted this device's vault: start the memory-only session.
  // An unconfirmed vault is confirmed by it (its plaintext fallback goes).
  // `assertion` signed a server challenge, when there is one to spend.
  private async startVaultSession(
    record: VaultRecord,
    privkeyHex: string,
    assertion: AssertionWire | null
  ): Promise<void> {
    if (isVaultUnconfirmed(record)) {
      clearVaultUnconfirmed();
      localStorage.removeItem('nostrcooking_privateKey');
    }
    const signer = new NDKPrivateKeySigner(privkeyHex);
    this.ndk.signer = signer;
    const user = await signer.user();

    this.updateState({
      isAuthenticated: true,
      user,
      publicKey: user.hexpubkey,
      authMethod: 'passkey',
      isLoading: false,
      error: null
    });
    localStorage.setItem('nostrcooking_loggedInPublicKey', user.hexpubkey);

    if (assertion && this.isSyncDue(record)) {
      // Fire-and-forget: both manage the pending flag themselves.
      if (isUploadPending()) void uploadVault(record, assertion);
      else void refreshVaultEntry(record, assertion);
    }
  }

  // "Use a different passkey" (the chip, the sign-in sheet, and the next
  // unlock after a cancel): a discoverable get() lists every zap.cooking
  // passkey. The saved one unlocks this device's vault (no server); any
  // other opens its server copy. One saved passkey account per device: a
  // different account than the saved vault throws VaultConflictError with
  // `resume`, so "Replace saved login?" can finish without a second prompt.
  async signInWithAnyPasskey(): Promise<void> {
    if (!browser) throw new Error('Browser environment required');
    const local = getVaultRecord();
    this.updateState({ isLoading: true, error: null });
    try {
      const challenge = PASSKEY_SYNC_ENABLED ? await fetchChallengeSafe() : null;
      const picked = await pickPasskey(challenge);
      this.unlockCancelledThisLoad = false;

      if (local?.keys.some((k) => k.credentialId === picked.credentialId)) {
        const privkeyHex = await openVaultWithPrf(local, picked.credentialId, picked.prfOutput);
        await this.startVaultSession(local, privkeyHex, challenge ? picked.assertion : null);
        return;
      }

      if (!challenge) {
        throw new SyncSignInError('Could not reach the sign-in service');
      }
      const synced = await openSyncedVault(picked);
      if (local && local.pubkey !== synced.record.pubkey) {
        const conflict = new VaultConflictError(local.pubkey);
        conflict.resume = () => this.adoptSyncedSession(synced);
        this.updateState({ isLoading: false });
        throw conflict;
      }
      await this.adoptSyncedSession(synced);
    } catch (error) {
      if (error instanceof VaultConflictError) throw error;
      if (isCeremonyCancelled(error)) this.unlockCancelledThisLoad = true;
      this.ndk.signer = null;
      this.updateState({
        isAuthenticated: false,
        user: null,
        publicKey: '',
        authMethod: null,
        isLoading: false,
        error: isCeremonyCancelled(error)
          ? null
          : error instanceof Error
            ? error.message
            : 'Passkey sign-in failed'
      });
      throw error;
    }
  }

  // Start a session from a passkey's decrypted server copy and make it this
  // device's saved login (replacing any other: one per device). The copy is
  // proven to open with that passkey, so it is confirmed — any plaintext key
  // an unconfirmed vault kept here goes with the vault it backed.
  private async adoptSyncedSession({ privkeyHex, record }: SyncSignInResult): Promise<void> {
    const signer = new NDKPrivateKeySigner(privkeyHex);
    this.ndk.signer = signer;
    const user = await signer.user();

    this.updateState({
      isAuthenticated: true,
      user,
      publicKey: user.hexpubkey,
      authMethod: 'passkey',
      isLoading: false,
      error: null
    });
    localStorage.setItem('nostrcooking_loggedInPublicKey', user.hexpubkey);
    // Session is live — NOW persist (a failed decrypt never reaches here).
    // An unconfirmed vault's plaintext fallback goes with the vault it backed.
    if (isVaultUnconfirmed()) localStorage.removeItem('nostrcooking_privateKey');
    deleteVaultRecord();
    saveVaultRecord(record);
    setSyncEnabled(true);
    setUploadPending(false);
    setServerCopyUnconfirmed(false);
  }

  // Sync preference for an unconfirmed vault: just stored — the encrypted
  // copy uploads at the confirming unlock, never before.
  setUnconfirmedVaultSync(on: boolean): void {
    const record = getVaultRecord();
    if (!record || !isVaultUnconfirmed(record)) throw new Error('No unconfirmed passkey on this device');
    setSyncEnabled(on);
    setUploadPending(on && !!syncableKeyEntry(record));
    this.updateState({});
  }

  // "Forget this login on this device" (signed out, from the sign-in sheet):
  // removes the saved passkey login — the local vault, and the plaintext key
  // an unconfirmed one still keeps. Nothing on the server changes, so a
  // confirmed vault with a synced copy can be restored by signing in with
  // the passkey. Without one, the backup key is the only way back, so the
  // caller must have had it saved first (backupSaved: the backup flow's
  // Download or verified Copy) — refused otherwise. Changes this account
  // hasn't sent go too, and first: the caller has warned about them, and if
  // they can't be deleted the login stays.
  async forgetSavedLogin({ backupSaved = false }: { backupSaved?: boolean } = {}): Promise<void> {
    if (!browser) throw new Error('Browser environment required');
    if (this.authState.isAuthenticated) throw new Error('Sign out first to forget a saved login.');
    const record = getVaultRecord();
    if (!record) return;
    if (!this.savedLoginHasServerCopy() && !backupSaved) {
      throw new Error('Save your backup key before forgetting this login.');
    }
    try {
      await deleteKept(record.pubkey);
    } catch (error) {
      console.warn('[AuthManager] Could not delete kept changes:', error);
      throw new Error('Could not forget this login.');
    }
    if (isVaultUnconfirmed(record)) localStorage.removeItem('nostrcooking_privateKey');
    deleteVaultRecord();
    setSyncEnabled(false);
    setUploadPending(false);
    setServerCopyUnconfirmed(false);
    if (localStorage.getItem('nostrcooking_loggedInPublicKey') === record.pubkey) {
      localStorage.removeItem('nostrcooking_loggedInPublicKey');
    }
    this.unlockCancelledThisLoad = false;
    this.updateState({});
    // Another open tab could still keep something until the login above was gone.
    await deleteKept(record.pubkey).catch((error) =>
      console.warn('[AuthManager] Could not delete kept changes again:', error)
    );
  }

  // The saved login's key for the backup flow before Forget, without a
  // prompt: an unconfirmed vault's plaintext fallback. Null otherwise — use
  // revealSavedLoginKey().
  getSavedLoginPlaintextKey(): string | null {
    const record = getVaultRecord();
    if (!record || !isVaultUnconfirmed(record)) return null;
    const stored = localStorage.getItem('nostrcooking_privateKey');
    return stored && /^[0-9a-fA-F]{64}$/.test(stored) ? stored.toLowerCase() : null;
  }

  // One unlock ceremony that only reads the saved login's key, for its
  // backup before Forget: memory only, no session, nothing persisted.
  async revealSavedLoginKey(): Promise<string> {
    if (!browser) throw new Error('Browser environment required');
    const record = getVaultRecord();
    if (!record) throw new Error('No saved login on this device');
    const { privkeyHex } = await unlockPasskey(record);
    return privkeyHex;
  }

  // Whether the saved login has a copy on Zap Cooking's servers (as far as
  // this device knows): sync on and nothing left to upload.
  savedLoginHasServerCopy(): boolean {
    const record = getVaultRecord();
    return (
      !!record &&
      PASSKEY_SYNC_ENABLED &&
      isSyncEnabled() &&
      !isUploadPending() &&
      !isVaultUnconfirmed(record) &&
      !!syncableKeyEntry(record)
    );
  }

  // Enroll a passkey for the current nsec session. The plaintext key is
  // deleted ONLY after enrollPasskey has verified a full round-trip on a
  // real get() assertion; any earlier failure leaves storage untouched.
  //
  // opts.sync (R1 toggle, default ON in the UI): when true, the verify-get
  // ceremony signs over a server challenge so its assertion doubles as the
  // vault-sync TOFU PUT — enrollment is ALWAYS exactly two prompts (create
  // + verify-get), sync on or off. Upload failure never fails enrollment:
  // the pending flag retries on the next unlock's ceremony.
  //
  // opts.migrate: guided re-enrollment for pre-Phase-2 records (no stored
  // SPKI). Mints a NEW credential (excludeCredentials must be empty — the
  // provider would refuse otherwise), re-encrypts under a fresh DEK, and
  // replaces the record; the old passkey becomes a provider-side orphan
  // (disclosed in the UI copy).
  //
  // One prompt where the provider returns PRF at create(): the vault is then
  // UNCONFIRMED — the plaintext key and this nsec session stay exactly as
  // they were. The next visit starts locked and its unlock confirms the vault
  // (unlockVault). The sync upload waits for that unlock's assertion (pending
  // flag). Returns whether the vault is confirmed.
  async enrollVault(opts?: { sync?: boolean; migrate?: boolean }): Promise<{ confirmed: boolean }> {
    if (!browser) throw new Error('Browser environment required');
    const { isAuthenticated, authMethod, publicKey } = this.authState;
    if (!isAuthenticated || (authMethod !== 'privateKey' && authMethod !== 'passkey')) {
      throw new Error('Passkey protection requires an active private-key session');
    }
    const privkeyHex = this.getSessionPrivateKeyHex();
    if (!privkeyHex) throw new Error('Session private key unavailable');

    let label = 'Zap Cooking';
    try {
      label = `Zap Cooking · ${nip19.npubEncode(publicKey).slice(0, 13)}…`;
    } catch {
      /* keep default */
    }

    const wantSync = PASSKEY_SYNC_ENABLED && opts?.sync === true;
    const serverChallenge = wantSync ? await fetchChallengeSafe() : null;

    // One prompt only where the plaintext key is stored to fall back on: a
    // passkey session (re-create for sync) has none, so it keeps create + get.
    // Never for migrate, which replaces a confirmed vault.
    const hasPlaintextKey =
      authMethod === 'privateKey' && !!localStorage.getItem('nostrcooking_privateKey');
    const { record, assertion, confirmed } = await enrollPasskey(privkeyHex, publicKey, label, {
      allowCreatePrf: hasPlaintextKey && !opts?.migrate,
      ...(serverChallenge ? { serverChallenge } : {}),
      ...(opts?.migrate ? { excludeExisting: false } : {})
    });

    if (!confirmed) {
      // enrollPasskey marked the record unconfirmed before saving it. This
      // session carries on as an nsec session; the next visit starts locked.
      if (wantSync) {
        setSyncEnabled(true);
        if (syncableKeyEntry(record)) setUploadPending(true);
      } else if (opts?.sync === false) {
        setSyncEnabled(false);
      }
      this.updateState({});
      return { confirmed: false };
    }

    localStorage.removeItem('nostrcooking_privateKey');
    this.updateState({ authMethod: 'passkey' });

    if (wantSync) {
      setSyncEnabled(true);
      if (serverChallenge && assertion && syncableKeyEntry(record)) {
        void uploadVault(record, assertion);
      } else if (syncableKeyEntry(record)) {
        // Challenge fetch failed — the local vault is complete; the upload
        // retries on the next unlock's ceremony (pending flag).
        setUploadPending(true);
      }
      // No syncable entry (provider without getPublicKey): sync simply
      // cannot happen for this credential — nothing to retry.
    } else if (opts?.sync === false) {
      setSyncEnabled(false);
    }
    return { confirmed: true };
  }

  // The unlock of an unconfirmed vault didn't succeed: sign in from the
  // plaintext key it was backing up. A cancel-shaped error (NotAllowedError)
  // never removes the vault by itself — it can be a dismissed sheet or a
  // provider whose PRF get() fails (Microsoft Password Manager raises the
  // same error). From the second one on (counted across visits, since this
  // signs the user in) the enroll card asks: keep trying, or remove it and
  // save the backup key. Any other failure removes the vault at once and
  // raises the backup-key message.
  private async fallBackFromUnconfirmedVault(error: unknown): Promise<boolean> {
    const plaintext = localStorage.getItem('nostrcooking_privateKey');
    if (!plaintext) return false;
    if (!isCeremonyCancelled(error)) {
      this.discardUnconfirmedVault();
      this.vaultConfirmFailed = true;
    } else if (countCancelledUnlock() >= 2) {
      this.vaultCancelChoice = true;
    }
    // A kept (still unconfirmed) vault isn't adopted: this is an nsec session.
    await this.authenticateWithPrivateKey(plaintext);
    return true;
  }

  // Sign in from the plaintext key behind an unconfirmed vault this browser
  // can't unlock at all (no WebAuthn here): the vault stays for a browser
  // that can.
  async signInPastUnconfirmedVault(): Promise<void> {
    const plaintext = localStorage.getItem('nostrcooking_privateKey');
    if (plaintext && isVaultUnconfirmed()) await this.authenticateWithPrivateKey(plaintext);
  }

  // True once after an unconfirmed vault's unlock failed and it was removed.
  takeVaultConfirmFailure(): boolean {
    const failed = this.vaultConfirmFailed;
    this.vaultConfirmFailed = false;
    return failed;
  }

  // True once after a second (or later) cancel-shaped unlock of an
  // unconfirmed vault: offer keep trying / remove and save the backup key.
  takeVaultCancelChoice(): boolean {
    const offer = this.vaultCancelChoice && isVaultUnconfirmed();
    this.vaultCancelChoice = false;
    return offer;
  }

  // Drop an unconfirmed vault. Nothing is lost: the plaintext key never left.
  // A Settings enrollment uploaded nothing (its upload waits for the
  // confirming unlock); a signup's registration-authorized server copy is
  // unconfirmed and expires on its own.
  discardUnconfirmedVault(): void {
    if (!isVaultUnconfirmed()) return;
    deleteVaultRecord();
    setSyncEnabled(false);
    setUploadPending(false);
    // A registration-authorized server copy can't be deleted without an
    // assertion; unconfirmed entries expire on their own (30 days).
    setServerCopyUnconfirmed(false);
    this.updateState({});
  }

  // Passkey-first signup (Phase 3): enroll a JUST-GENERATED key, then start
  // the session through the same-pubkey ADOPTION branch of
  // authenticateWithPrivateKey — the plaintext key is never written to
  // storage at any instant (pinned by test with a setItem spy). Composition
  // of three merged primitives: enrollPasskey → authenticate(adopts) →
  // uploadVault. Two prompts total; with opts.sync the verify-get carries
  // the TOFU PUT assertion (Phase 2 pattern).
  //
  // Failure at any point is non-destructive: nothing persisted, no session
  // — the caller (signup UI) lets the user retry, or skip into today's
  // plaintext path, which still works unchanged.
  //
  // opts.signIn (default true): false leaves signing in to the caller, so
  // signup can sign in only once its "keep your account safe" step has
  // fully succeeded. opts.awaitUpload: wait for the sync upload and report
  // it (`uploaded`), so a passkey-only signup can require a backup key when
  // the off-device copy didn't land. Without it the upload stays
  // fire-and-forget and `uploaded` is null.
  async enrollAtSignup(
    privkeyHex: string,
    pubkey: string,
    opts?: { sync?: boolean; signIn?: boolean; awaitUpload?: boolean }
  ): Promise<{ uploaded: boolean | null; confirmed: boolean }> {
    if (!browser) throw new Error('Browser environment required');
    if (!PASSKEY_SIGNUP_ENABLED) throw new Error('Passkey signup is not enabled');

    // Defense-in-depth (same philosophy as removeVault's guard): a fresh
    // keypair can never own an existing record, so any record here is a
    // FOREIGN vault — enrolling would silently overwrite it. The signup UI
    // pre-empts this with the conflict dialog; the method refuses
    // independently in case that gating ever regresses.
    const existing = getVaultRecord();
    if (existing && existing.pubkey !== pubkey) {
      throw new VaultConflictError(existing.pubkey);
    }

    let label = 'Zap Cooking';
    try {
      label = `Zap Cooking · ${nip19.npubEncode(pubkey).slice(0, 13)}…`;
    } catch {
      /* keep default */
    }

    const wantSync = PASSKEY_SYNC_ENABLED && opts?.sync === true;
    const serverChallenge = wantSync ? await fetchChallengeSafe() : null;

    // One prompt where the provider returns PRF at create() (PR B): the
    // vault starts UNCONFIRMED, exactly as in Settings (#907). Signing in
    // then doesn't adopt it — authenticateWithPrivateKey stores the
    // plaintext key as an nsec session does — and the next visit's unlock
    // confirms it. Without a create()-time PRF result: create + get, as before.
    const { record, assertion, registration, confirmed } = await enrollPasskey(
      privkeyHex,
      pubkey,
      label,
      { allowCreatePrf: true, ...(serverChallenge ? { serverChallenge } : {}) }
    );

    // Record exists for this pubkey now. Confirmed: this authenticates via
    // adoption (authMethod 'passkey', plaintext never persisted).
    // Unconfirmed: an nsec session whose plaintext key is the fallback.
    if (opts?.signIn !== false) await this.authenticateWithPrivateKey(privkeyHex);

    let uploaded: boolean | null = null;
    if (wantSync) {
      setSyncEnabled(true);
      if (serverChallenge && assertion && syncableKeyEntry(record)) {
        if (opts?.awaitUpload) uploaded = await uploadVault(record, assertion);
        else void uploadVault(record, assertion);
      } else if (registration && syncableKeyEntry(record)) {
        // One prompt, no assertion: the create() response authorizes the
        // first upload, stored unconfirmed server-side until the next
        // unlock's assertion confirms it. On failure the pending flag makes
        // that unlock upload with its assertion instead.
        if (opts?.awaitUpload) uploaded = await uploadVaultWithRegistration(record, registration);
        else void uploadVaultWithRegistration(record, registration);
      } else {
        if (syncableKeyEntry(record)) setUploadPending(true);
        if (opts?.awaitUpload) uploaded = false;
      }
    } else if (opts?.sync === false) {
      setSyncEnabled(false);
    }
    return { uploaded, confirmed };
  }

  // Remove the vault (downgrade to plaintext-localStorage sessions). Requires
  // a FRESH unlock ceremony even when the session is already unlocked — it
  // proves user presence at removal time and guarantees we hold the nsec for
  // the downgrade. Write order: plaintext first, record deletion second, so
  // there is never a moment where neither exists.
  async removeVault(): Promise<void> {
    if (!browser) throw new Error('Browser environment required');
    const record = getVaultRecord();
    if (!record) return;

    // Defense-in-depth (B ruling): removal is only valid inside the session
    // that owns the record. Without this, a user in a DIFFERENT account's
    // session (e.g. NIP-07) who completed the foreign ceremony would get the
    // other account's nsec written to plaintext and their live session
    // silently switched to it. Refuse BEFORE any ceremony, independent of
    // whatever UI gating exists above.
    if (!this.authState.isAuthenticated || this.authState.publicKey !== record.pubkey) {
      throw new Error(
        'This passkey vault belongs to a different account than the current session. ' +
          'Sign in as that account to remove it.'
      );
    }
    // Unconfirmed: the plaintext key is still here, so no ceremony is needed
    // (and the provider may be one that can't complete it).
    if (isVaultUnconfirmed(record)) {
      this.discardUnconfirmedVault();
      return;
    }

    // Removal's fresh unlock ceremony doubles as the server-blob DELETE
    // assertion (single prompt — never a second). Challenge fetch failure
    // degrades to local-only removal; the orphaned blob expires via the
    // server's 370-day TTL (R4 backstop).
    let serverChallenge: string | null = null;
    if (PASSKEY_SYNC_ENABLED && isSyncEnabled() && syncableKeyEntry(record)) {
      serverChallenge = await fetchChallengeSafe();
    }

    const { privkeyHex, assertion } = await unlockPasskey(
      record,
      serverChallenge ? { serverChallenge } : undefined
    );
    localStorage.setItem('nostrcooking_privateKey', privkeyHex);
    localStorage.setItem('nostrcooking_loggedInPublicKey', record.pubkey);
    deleteVaultRecord();
    setSyncEnabled(false);
    setUploadPending(false);
    setServerCopyUnconfirmed(false);

    if (serverChallenge && assertion) {
      // Best-effort, never blocks the downgrade; 404 = already gone.
      void deleteVaultBlob(assertion);
    }

    if (!this.ndk.signer) this.ndk.signer = new NDKPrivateKeySigner(privkeyHex);
    this.updateState({ authMethod: 'privateKey' });
  }

  // New-device sign-in via a synced passkey (Phase 2). ONE ceremony: the
  // discoverable get() carries both the server challenge (gates the blob
  // fetch) and prf.eval (decrypts it). Only after the decrypted key
  // byte-verifies against the record pubkey do we establish the session and
  // persist the record — the device then behaves as a Phase 1 device
  // (subsequent unlocks are local, no network). Any failure leaves storage
  // untouched and the caller falls through to normal login.
  async signInWithPasskeySync(): Promise<void> {
    if (!browser) throw new Error('Browser environment required');
    if (!PASSKEY_SYNC_ENABLED) throw new Error('Passkey sign-in is not enabled');

    this.updateState({ isLoading: true, error: null });
    try {
      await this.adoptSyncedSession(await signInWithPasskey());
    } catch (error) {
      this.ndk.signer = null;
      this.updateState({
        isAuthenticated: false,
        user: null,
        publicKey: '',
        authMethod: null,
        isLoading: false,
        error: isCeremonyCancelled(error)
          ? null
          : error instanceof Error
            ? error.message
            : 'Passkey sign-in failed'
      });
      throw error;
    }
  }

  // Toggle cross-device sync for an enrolled vault (R1 kill-switch). Both
  // directions need one passkey ceremony (disclosed in the UI copy): OFF
  // must produce a DELETE assertion; ON-later must produce the TOFU PUT
  // assertion. Same ownership guard as removeVault.
  async setVaultSync(on: boolean): Promise<void> {
    if (!browser) throw new Error('Browser environment required');
    if (!PASSKEY_SYNC_ENABLED) throw new Error('Passkey sync is not enabled');
    const record = getVaultRecord();
    if (!record) throw new Error('No passkey vault found on this device');
    if (!this.authState.isAuthenticated || this.authState.publicKey !== record.pubkey) {
      throw new Error('Vault sync can only be changed from the account that owns the vault.');
    }
    if (!syncableKeyEntry(record)) {
      throw new Error(
        'This vault was created before cross-device sign-in existed. Re-create the passkey to enable it.'
      );
    }
    if (isVaultUnconfirmed(record)) {
      throw new Error('Confirm your passkey first.');
    }

    const serverChallenge = await fetchChallengeSafe();
    if (!serverChallenge) {
      throw new Error('Could not reach the sync service. Nothing was changed.');
    }
    const { assertion } = await unlockPasskey(record, { serverChallenge });
    if (!assertion) throw new Error('Passkey did not produce a usable confirmation.');

    if (on) {
      const ok = await uploadVault(record, assertion);
      if (!ok) {
        setUploadPending(false); // uploadVault set it; a failed opt-in stays OFF
        throw new Error('Could not upload the encrypted vault. Sync remains off.');
      }
      setSyncEnabled(true);
    } else {
      await deleteVaultBlob(assertion); // 404 = already gone (idempotent)
      setSyncEnabled(false);
      setUploadPending(false);
      setServerCopyUnconfirmed(false);
    }
  }

  // Whose data a logout deletes: a session that never came back is still theirs.
  private signedInPubkey(): string {
    return (
      this.authState.publicKey ||
      (browser && localStorage.getItem('nostrcooking_loggedInPublicKey')) ||
      ''
    );
  }

  // Logout and clear all authentication data
  async logout(): Promise<void> {
    const pubkey = this.signedInPubkey();
    // Clear NIP-46 signer if present
    if (this.nip46Signer) {
      this.nip46Signer = null;
    }

    this.updateState({
      isAuthenticated: false,
      user: null,
      publicKey: '',
      authMethod: null,
      isLoading: false,
      error: null
    });

    this.clearStorage();
    // Wallets, cached balances, Spark mnemonics, group/publish/offline
    // databases. Explicit logout only — see sessionCleanup for why this
    // is not part of clearStorage().
    await clearAccountData(pubkey);
    this.ndk.signer = null;
  }

  // Clear localStorage. The passkey vault record (nostrcooking_vault_v1) is
  // deliberately NOT in this list: logout ends the session but must leave the
  // vault intact so the user can unlock again later. Removal is an explicit,
  // unlock-gated settings action (removeVault).
  private clearStorage(): void {
    if (browser) {
      // An unconfirmed vault must never outlive the plaintext key it backs
      // up: nothing has shown this provider can unlock it.
      if (isVaultUnconfirmed()) deleteVaultRecord();
      this.dropPendingPairing();
      localStorage.removeItem('nostrcooking_loggedInPublicKey');
      localStorage.removeItem('nostrcooking_privateKey');
      localStorage.removeItem('nostrcooking_authMethod');
      localStorage.removeItem('nostrcooking_nip46');
      localStorage.removeItem(NIP46_BUNKER_PENDING_KEY);
    }
  }

  // Check if NIP-07 extension is available
  isNIP07Available(): boolean {
    return browser && !!window.nostr;
  }

  // Get user profile
  async getUserProfile(): Promise<any> {
    if (!this.authState.user) {
      throw new Error('No authenticated user');
    }

    return await this.authState.user.fetchProfile();
  }
}

// Global auth manager instance
let authManager: AuthManager | null = null;
let resolveCreated: (m: AuthManager) => void = () => {};
const created = new Promise<AuthManager>((resolve) => {
  resolveCreated = resolve;
});

/**
 * The auth manager, once the root layout has created it. Pages render (and
 * can be used) before that, so a caller that needs the session waits here.
 */
export function whenAuthManagerCreated(): Promise<AuthManager> {
  return created;
}

export function createAuthManager(ndk: any): AuthManager {
  if (!authManager) {
    authManager = new AuthManager(ndk);
    resolveCreated(authManager);
  } else {
    // Update NDK instance if it has changed
    authManager['ndk'] = ndk;
  }
  return authManager;
}

export function getAuthManager(): AuthManager | null {
  return authManager;
}
