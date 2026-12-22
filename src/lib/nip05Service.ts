import { browser } from '$app/environment';
import type NDK from '@nostr-dev-kit/ndk';
import { get } from 'svelte/store';
import { profileCacheManager } from './profileCache';
import { ndk } from './nostr';
import { signNip98AuthHeader } from './nip98';
import { updateOwnKind0 } from './ownKind0';
import { isReservedName } from './reservedNames';

/**
 * NIP-05 Service
 * Handles claiming and managing zap.cooking NIP-05 identifiers for paid members
 */

export interface Nip05Claim {
  username: string;
  pubkey: string;
  tier: 'cook_plus' | 'pro_kitchen' | 'founders';
  claimedAt: number;
}

export interface Nip05ClaimResult {
  success: boolean;
  nip05?: string;
  username?: string;
  error?: string;
}

/** Whether a username is available. False also when that couldn't be checked: see checkUsername. */
export async function checkUsernameAvailable(username: string): Promise<boolean> {
  return (await checkUsername(username)) === 'free';
}

/** `unknown`: it couldn't be checked, so don't say it's taken. */
export async function checkUsername(username: string): Promise<'free' | 'taken' | 'unknown'> {
  if (!browser) return 'unknown';
  
  const trimmed = username.trim().toLowerCase();
  
  // Not a name anyone can have (alphanumeric + underscore, 3-20 chars)
  if (!/^[a-z0-9_]{3,20}$/.test(trimmed)) {
    return 'taken';
  }
  
  try {
    const response = await fetch(`/api/nip05/check-availability?username=${encodeURIComponent(trimmed)}`);
    
    if (!response.ok) {
      console.error('[NIP-05] Check availability error:', response.status);
      return 'unknown';
    }
    
    const data = await response.json();
    if (typeof data?.available !== 'boolean') return 'unknown';
    return data.available ? 'free' : 'taken';
  } catch (error) {
    console.error('[NIP-05] Error checking username availability:', error);
    return 'unknown';
  }
}

/**
 * Claim a NIP-05 identifier for a user
 */
export async function claimNip05(
  username: string,
  pubkey: string,
  tier: 'cook_plus' | 'pro_kitchen' | 'founders'
): Promise<Nip05ClaimResult> {
  if (!browser) {
    return { success: false, error: 'Browser environment required' };
  }
  
  const trimmed = username.trim().toLowerCase();
  
  // Validate username
  if (!/^[a-z0-9_]{3,20}$/.test(trimmed)) {
    return { success: false, error: 'Username must be 3-20 characters (letters, numbers, underscore only)' };
  }
  
  // The server only accepts a claim signed (NIP-98) by the pubkey being claimed.
  const bodyString = JSON.stringify({ username: trimmed, pubkey, tier });
  let authorization: string;
  try {
    authorization = await signNip98AuthHeader(get(ndk), {
      method: 'POST',
      url: new URL('/api/nip05/claim', window.location.origin).toString(),
      bodyString
    });
  } catch (error) {
    console.warn('[NIP-05] NIP-98 signing unavailable:', error);
    return { success: false, error: 'Your signer is needed to claim a username. Check your signer and try again.' };
  }

  try {
    const response = await fetch('/api/nip05/claim', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: authorization
      },
      body: bodyString
    });
    
    const data = await response.json();

    if (response.status === 401) {
      return { success: false, error: 'Could not verify your signature. Please try again.' };
    }
    
    if (!response.ok || !data.success) {
      return {
        success: false,
        error: data.error || 'Failed to claim NIP-05'
      };
    }
    
    return {
      success: true,
      nip05: data.nip05,
      username: data.username
    };
  } catch (error: any) {
    console.error('[NIP-05] Error claiming NIP-05:', error);
    return {
      success: false,
      error: error.message || 'Failed to claim NIP-05'
    };
  }
}

/**
 * Generate a suggested username from a pubkey or profile name
 */
export function generateSuggestedUsername(pubkey: string, displayName?: string): string {
  // If display name exists, try to use it
  if (displayName) {
    // Clean the display name: remove spaces, special chars, make lowercase
    const cleaned = displayName
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '')
      .substring(0, 20);
    
    if (cleaned.length >= 3) {
      return cleaned;
    }
  }
  
  // Fall back to using first 8 chars of pubkey
  return pubkey.substring(0, 8).toLowerCase();
}

/**
 * Update user's profile with NIP-05 identifier.
 * Changes only `nip05`; every other field of the latest kind:0 is kept
 * (see ownKind0). Returns false — publishing nothing — when the current
 * profile can't be loaded for certain; callers tell the user to retry
 * or add it in profile settings.
 */
export async function updateProfileWithNip05(
  ndk: NDK,
  pubkey: string,
  nip05: string
): Promise<boolean> {
  try {
    const { relayCount } = await updateOwnKind0(ndk, pubkey, { nip05 });
    console.log('[NIP-05] Profile updated with NIP-05, published to', relayCount, 'relays');

    // CustomName/CustomAvatar still read profileCache until they move to
    // the profile store; the resolver cache is already updated.
    profileCacheManager.invalidateProfile(pubkey);

    return true;
  } catch (error) {
    console.error('Failed to update profile with NIP-05:', error);
    return false;
  }
}

/**
 * Validate username format
 */
export function validateUsername(username: string): { valid: boolean; error?: string } {
  if (!username || username.trim().length === 0) {
    return { valid: false, error: 'Username is required' };
  }
  
  const trimmed = username.trim().toLowerCase();
  
  if (trimmed.length < 3) {
    return { valid: false, error: 'Username must be at least 3 characters' };
  }
  
  if (trimmed.length > 20) {
    return { valid: false, error: 'Username must be 20 characters or less' };
  }
  
  if (!/^[a-z0-9_]+$/.test(trimmed)) {
    return { valid: false, error: 'Username can only contain letters, numbers, and underscores' };
  }
  
  if (isReservedName(trimmed)) {
    return { valid: false, error: 'This username is reserved' };
  }
  
  return { valid: true };
}

