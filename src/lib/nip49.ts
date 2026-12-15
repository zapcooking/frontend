import * as nip49 from 'nostr-tools/nip49';
import { hexToBytes } from '$lib/passkeyVaultCrypto';

export const MIN_NIP49_PASSWORD_LENGTH = 8;

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Encrypt a 64-char hex private key into a NIP-49 `ncryptsec1…` string.
 * Uses scrypt log_n = 16 by default (standard interactive balance of security
 * and browser responsiveness).
 */
export function encryptPrivateKeyNip49(
  nsecHex: string,
  password: string,
  logn = 16
): string {
  const cleanHex = nsecHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanHex)) {
    throw new Error('Invalid private key format.');
  }
  if (password.length < MIN_NIP49_PASSWORD_LENGTH) {
    throw new Error(`Passphrase must be at least ${MIN_NIP49_PASSWORD_LENGTH} characters.`);
  }
  const secretBytes = hexToBytes(cleanHex);
  return nip49.encrypt(secretBytes, password, logn);
}

/**
 * Decrypt a NIP-49 `ncryptsec1…` string back to a 64-char hex private key.
 */
export function decryptPrivateKeyNip49(ncryptsec: string, password: string): string {
  const trimmed = ncryptsec.trim();
  if (!trimmed.startsWith('ncryptsec1')) {
    throw new Error('Expected an ncryptsec1 encrypted key.');
  }
  const bytes = nip49.decrypt(trimmed, password);
  return bytesToHex(bytes);
}
