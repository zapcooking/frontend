/**
 * At-rest storage for the Spark wallet mnemonic.
 *
 * V2 wraps the mnemonic in a NIP-44 encrypt-to-self envelope. Note the
 * honest limitation: for plaintext-nsec sessions the wrapping key is the
 * identity key sitting in `nostrcooking_privateKey` in the same
 * localStorage, so an attacker who can read one key can read the other —
 * the envelope is not a defense against local storage compromise there.
 * It IS a real defense for NIP-07 and passkey-vault sessions, where the
 * identity key never sits at rest, and it collapses to vault strength
 * once a user enrolls a passkey.
 *
 * Deriving the envelope key from something else was considered and
 * rejected: it would orphan every mnemonic already stored as V2.
 *
 * V1 (legacy) derived its key as `sha256(pubkey)` — the pubkey is public,
 * so a V1 record is decryptable by anyone who can read localStorage. V1
 * records must be migrated on sight, not merely on next wallet open.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { hexToBytes } from '@noble/hashes/utils.js'
import {
	encrypt,
	decryptWithSource,
	noteLegacyMigration,
	detectEncryptionMethod,
	getNostrBackupBlocker
} from '$lib/encryptionService'

const LOCAL_STORAGE_KEY_PREFIX = 'spark_wallet_'
// Original legacy-encrypted V2 record kept after a NIP-46 migration (#897):
// bunkers aren't yet verified to encrypt under the user's identity key
// (#899), so the copy that is known to open stays until they are. Shares
// the wallet prefix, so logout and clearAllSparkWallets remove it too.
const LEGACY_STASH_PREFIX = `${LOCAL_STORAGE_KEY_PREFIX}legacy_`

// ── V2 storage format ────────────────────────────────────────

interface StoredMnemonicV2 {
	version: 2
	ciphertext: string
}

// ── V1 legacy support (migration only) ──────────────────────

/** @deprecated V1 key derivation — used only for migrating old stored mnemonics */
function deriveKeyV1(pubkey: string): Uint8Array {
	const pubkeyBytes = hexToBytes(pubkey)
	return sha256(pubkeyBytes)
}

/** Decrypt a V1 (XChaCha20-Poly1305 with pubkey-derived key) stored mnemonic */
function decryptV1(pubkey: string, storedDataHex: string): string | null {
	try {
		const storedData = hexToBytes(storedDataHex)
		const nonce = storedData.slice(0, 24)
		const ciphertext = storedData.slice(24)
		const key = deriveKeyV1(pubkey)
		const cipher = xchacha20poly1305(key, nonce)
		const decrypted = cipher.decrypt(ciphertext)
		return new TextDecoder().decode(decrypted)
	} catch {
		return null
	}
}

// ── V2: NIP-44 encrypt-to-self ──────────────────────────────

/**
 * Saves an encrypted mnemonic to local storage using NIP-44 encrypt-to-self.
 * The mnemonic can only be decrypted with the user's Nostr private key.
 * @param pubkey The user's Nostr public key (hex string).
 * @param mnemonic The mnemonic string to encrypt and save.
 */
export async function saveMnemonic(pubkey: string, mnemonic: string): Promise<void> {
	const save = await prepareMnemonic(pubkey, mnemonic)
	save()(true)
}

async function sealMnemonic(pubkey: string, mnemonic: string): Promise<string> {
	const { ciphertext } = await encrypt(pubkey, mnemonic)
	const stored: StoredMnemonicV2 = { version: 2, ciphertext }
	return JSON.stringify(stored)
}

/**
 * Re-save a record under newer encryption, unless it changed or was wiped (a
 * logout) while the signer was working: then this must not put it back.
 * With `stashKey`, the old record is kept there, and written first.
 * @returns The new record, or null if it wasn't saved.
 */
async function upgradeMnemonicRecord(
	pubkey: string,
	mnemonic: string,
	raw: string,
	stashKey?: string
): Promise<string | null> {
	const record = await sealMnemonic(pubkey, mnemonic)
	const key = `${LOCAL_STORAGE_KEY_PREFIX}${pubkey}`
	if (localStorage.getItem(key) !== raw) return null
	if (stashKey) localStorage.setItem(stashKey, raw)
	localStorage.setItem(key, record)
	return record
}

/** What an account had saved: its record, and the older copy kept beside it. */
interface SavedPhrase {
	record: string | null
	stash: string | null
}

/**
 * Records still waiting to connect for the first time, each with what was
 * saved before it. Restores can overlap, and one that hasn't connected must
 * not count as what to put back when the next one fails.
 */
const unconnected = new Map<string, SavedPhrase>()

/**
 * Encrypt a phrase that is about to be connected for the first time.
 *
 * Nothing is saved until the returned `save` is called. Encrypting can wait
 * on the signer, so check that the phrase may still be saved right before
 * calling it; `save` doesn't wait for anything, so nothing can change between.
 *
 * `save` returns a function to call once, when connecting is over, saying
 * whether to keep the phrase. If not, it puts back the last phrase that wasn't
 * itself still waiting to connect: that may be a working wallet's only copy on
 * this device. It puts nothing back if the record has changed since.
 */
export async function prepareMnemonic(
	pubkey: string,
	mnemonic: string
): Promise<() => (keep: boolean) => void> {
	const record = await sealMnemonic(pubkey, mnemonic)
	return () => saveRecord(pubkey, record)
}

function saveRecord(pubkey: string, record: string): (keep: boolean) => void {
	const key = `${LOCAL_STORAGE_KEY_PREFIX}${pubkey}`
	const stashKey = `${LEGACY_STASH_PREFIX}${pubkey}`
	const current = localStorage.getItem(key)
	const previous = (current !== null && unconnected.get(current)) || {
		record: current,
		stash: localStorage.getItem(stashKey)
	}
	unconnected.set(record, previous)
	localStorage.setItem(key, record)
	// A new record supersedes any stashed legacy copy (it may be another wallet).
	localStorage.removeItem(stashKey)

	return (keep) => {
		unconnected.delete(record)
		if (keep || localStorage.getItem(key) !== record) return
		if (previous.record === null) localStorage.removeItem(key)
		else localStorage.setItem(key, previous.record)
		if (previous.stash !== null) localStorage.setItem(stashKey, previous.stash)
	}
}

/**
 * Loads and decrypts a mnemonic from local storage.
 * Handles both V2 (NIP-44) and V1 (legacy XChaCha20) formats.
 * V1 data is silently migrated to V2 on successful load when a signer is available.
 * @param pubkey The user's Nostr public key (hex string).
 * @returns The decrypted mnemonic string, or null if not found or decryption fails.
 */
/** Is a Breez wallet seed stored on this site for this account? (No decryption.) */
export function hasStoredMnemonic(pubkey: string): boolean {
	try {
		return typeof localStorage !== 'undefined' && !!localStorage.getItem(`${LOCAL_STORAGE_KEY_PREFIX}${pubkey}`)
	} catch {
		return false
	}
}

export async function loadMnemonic(pubkey: string): Promise<string | null> {
	return (await readMnemonic(pubkey))?.mnemonic ?? null
}

/**
 * Like `loadMnemonic`, and says which record the phrase came from, for
 * `deleteMnemonic`. If reading re-saved it, that is the new record.
 */
export async function readMnemonic(
	pubkey: string
): Promise<{ mnemonic: string; record: string } | null> {
	const raw = localStorage.getItem(`${LOCAL_STORAGE_KEY_PREFIX}${pubkey}`)
	if (!raw) return null

	// Try V2 JSON format first
	try {
		const parsed = JSON.parse(raw) as StoredMnemonicV2
		if (parsed.version === 2 && parsed.ciphertext) {
			const method = detectEncryptionMethod(parsed.ciphertext)
			const stashKey = `${LEGACY_STASH_PREFIX}${pubkey}`
			const stash = localStorage.getItem(stashKey)
			if (stash) {
				// Record was re-saved through a NIP-46 bunker: session path only,
				// then the stashed legacy copy (which gets the extension prompt).
				try {
					const { plaintext } = await decryptWithSource(pubkey, parsed.ciphertext, method, {
						legacy: 'off'
					})
					return { mnemonic: plaintext, record: raw }
				} catch {
					const stashed = JSON.parse(stash) as StoredMnemonicV2
					const { plaintext } = await decryptWithSource(
						pubkey,
						stashed.ciphertext,
						detectEncryptionMethod(stashed.ciphertext),
						{ legacy: 'prompt' }
					)
					return { mnemonic: plaintext, record: raw }
				}
			}
			const { plaintext, source } = await decryptWithSource(pubkey, parsed.ciphertext, method, {
				legacy: 'prompt'
			})
			let record = raw
			// Encrypted under a legacy key (#897): re-save under the session key.
			// Shape-checked first so a garbage decrypt is never persisted.
			if (source !== 'session' && /^[a-z]+( [a-z]+){11,23}$/.test(plaintext.trim())) {
				const nip46 = getNostrBackupBlocker() === 'nip46'
				try {
					const upgraded = await upgradeMnemonicRecord(
						pubkey,
						plaintext,
						raw,
						nip46 ? stashKey : undefined
					)
					if (upgraded) {
						record = upgraded
						noteLegacyMigration('saved Spark wallet', source)
					}
				} catch {
					// Signer unavailable — stays legacy-encrypted until next load
				}
			}
			return { mnemonic: plaintext, record }
		}
	} catch {
		// JSON parse failed — this is a V1 legacy hex string
	}

	// V1 legacy: decrypt with old method, then migrate to V2
	try {
		const mnemonic = decryptV1(pubkey, raw)
		if (!mnemonic) {
			console.error('[Wallet Storage] Failed to decrypt V1 mnemonic')
			return null
		}

		let record = raw
		// Silent migration to V2 (best-effort; if signer unavailable, skip)
		try {
			record = (await upgradeMnemonicRecord(pubkey, mnemonic, raw)) ?? raw
		} catch {
			// Migration failed (signer unavailable) — mnemonic stays in V1 until next load
		}

		return { mnemonic, record }
	} catch (error) {
		console.error('[Wallet Storage] Failed to decrypt mnemonic:', error)
		return null
	}
}

/**
 * Checks if a mnemonic exists in local storage for a given public key.
 * @param pubkey The user's Nostr public key (hex string).
 * @returns True if a mnemonic exists, false otherwise.
 */
export function hasMnemonic(pubkey: string): boolean {
	return localStorage.getItem(`${LOCAL_STORAGE_KEY_PREFIX}${pubkey}`) !== null
}

/**
 * Is this pubkey's stored mnemonic still in the legacy V1 format?
 *
 * Cheap and synchronous (no decryption, no signer) so it can gate the
 * login-time sweep without cost for the common V2 case.
 * @param pubkey The user's Nostr public key (hex string).
 */
export function hasLegacyMnemonic(pubkey: string): boolean {
	const raw = localStorage.getItem(`${LOCAL_STORAGE_KEY_PREFIX}${pubkey}`)
	if (!raw) return false
	try {
		const parsed = JSON.parse(raw) as StoredMnemonicV2
		return !(parsed?.version === 2 && !!parsed.ciphertext)
	} catch {
		// Not JSON — a V1 legacy hex string.
		return true
	}
}

/**
 * Upgrade a V1 record to V2 without opening the wallet.
 *
 * `loadMnemonic` already migrates on read, but it only runs when the user
 * actually opens the Spark wallet — so a V1 record could sit decryptable-
 * by-anyone indefinitely. This is the proactive sweep, called once per
 * pubkey at login.
 *
 * V1 data is left untouched unless the V2 write succeeds, so a failure
 * here can never lose the mnemonic; the next attempt simply retries.
 *
 * @param pubkey The user's Nostr public key (hex string).
 * @returns True if a record was migrated, false if there was nothing to do.
 */
export async function migrateLegacyMnemonic(pubkey: string): Promise<boolean> {
	const raw = localStorage.getItem(`${LOCAL_STORAGE_KEY_PREFIX}${pubkey}`)
	if (!raw || !hasLegacyMnemonic(pubkey)) return false

	const mnemonic = decryptV1(pubkey, raw)
	if (!mnemonic) {
		console.error('[Wallet Storage] Could not decrypt V1 mnemonic for migration')
		return false
	}

	// The key is overwritten only after encrypt() resolves, so a
	// signer denial throws here and leaves the V1 record in place.
	return (await upgradeMnemonicRecord(pubkey, mnemonic, raw)) !== null
}

/**
 * Deletes a saved mnemonic, and the older copy kept beside it, if `record` is
 * still what's saved. Reading one can wait on the signer, and a good phrase may
 * have been saved since.
 * @param pubkey The user's Nostr public key (hex string).
 * @param record The record to delete, from `readMnemonic`.
 */
export function deleteMnemonic(pubkey: string, record: string): void {
	if (localStorage.getItem(`${LOCAL_STORAGE_KEY_PREFIX}${pubkey}`) !== record) return
	localStorage.removeItem(`${LOCAL_STORAGE_KEY_PREFIX}${pubkey}`)
	localStorage.removeItem(`${LEGACY_STASH_PREFIX}${pubkey}`)
}

/**
 * Clears all Spark wallet mnemonics from local storage.
 */
export function clearAllSparkWallets(): void {
	const keysToRemove: string[] = []
	for (let i = 0; i < localStorage.length; i++) {
		const key = localStorage.key(i)
		if (key && key.startsWith(LOCAL_STORAGE_KEY_PREFIX)) {
			keysToRemove.push(key)
		}
	}
	keysToRemove.forEach((key) => localStorage.removeItem(key))
}
