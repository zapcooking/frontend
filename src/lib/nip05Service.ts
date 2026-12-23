import { browser } from '$app/environment';
import type NDK from '@nostr-dev-kit/ndk';
import { get } from 'svelte/store';
import { profileCacheManager } from './profileCache';
import { ndk } from './nostr';
import { signNip98AuthHeader } from './nip98';
import { loadLatestKind0, publishKind0Changes, withPendingKind0 } from './ownKind0';
import { rememberOwnName } from './ownName';
import { ingestProfileEvent } from './profileResolver';
import { isReservedName } from './reservedNames';
import { clearVanityDirectoryCache } from './vanityUrl';
import { isZapCookingAddress } from './zapCookingAddress';

/**
 * NIP-05 Service
 * Handles claiming and managing zap.cooking NIP-05 identifiers for paid members
 */

/** The plans whose members choose a name. Our server goes by the membership record instead. */
export type NameTier = 'cook_plus' | 'pro_kitchen' | 'founders' | 'lifetime';

export interface Nip05ClaimResult {
  success: boolean;
  nip05?: string;
  username?: string;
  error?: string;
  /** True: our server said no, so nothing changed. False: no clear answer, so we don't know. */
  refused?: boolean;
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
  tier: NameTier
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
        error: data.error || 'Failed to claim NIP-05',
        // A 5xx can also mean that our server got no answer from Pantry.
        refused: response.status < 500
      };
    }

    rememberOwnName(pubkey, data.username);
    clearVanityDirectoryCache(); // Share links use the name.

    return {
      success: true,
      nip05: data.nip05,
      username: data.username
    };
  } catch (error: any) {
    console.error('[NIP-05] Error claiming NIP-05:', error);
    return {
      success: false,
      error: error.message || 'Failed to claim NIP-05',
      refused: false
    };
  }
}

/**
 * A name to offer, made from the one on their profile, or '' if nothing usable is left:
 * "Zap Cooking" gives zap_cooking, "seth.sager" gives sethsager and "寿司" gives nothing.
 */
export function suggestedName(profile: { name?: string; display_name?: string }): string {
  const name = (profile.name?.trim() || profile.display_name || '')
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_/, '')
    .slice(0, 20)
    .replace(/_$/, '');
  return name.length >= 3 ? name : '';
}

/** What happened to the profile. `ask`: it shows an address from another site, so ask first. */
export type ProfileStep =
  | { status: 'added' }
  | { status: 'ask'; other: string }
  | { status: 'failed' };

/**
 * Put a member's zap.cooking name on their profile. Only `nip05` changes. It's read from the
 * same fresh profile that gets updated, and an address from another site is only replaced when
 * it's the one they agreed to replace.
 */
export async function addNameToProfile(
  ndk: NDK,
  pubkey: string,
  nip05: string,
  agreedToReplace?: string
): Promise<ProfileStep> {
  try {
    const loaded = withPendingKind0(ndk, pubkey, await loadLatestKind0(ndk, pubkey));
    const found = loaded.status === 'found' ? loaded.content.nip05 : '';
    const now = typeof found === 'string' ? found.trim() : '';
    if (loaded.status === 'found' && now.toLowerCase() === nip05) {
      ingestProfileEvent(pubkey, loaded.event);
      return { status: 'added' };
    }
    if (now && !isZapCookingAddress(now) && now !== agreedToReplace) {
      return { status: 'ask', other: now };
    }
    await publishKind0Changes(ndk, pubkey, loaded, { nip05 });
    // CustomName/CustomAvatar still read profileCache until they move to
    // the profile store; the resolver cache is already updated.
    profileCacheManager.invalidateProfile(pubkey);
    return { status: 'added' };
  } catch (error) {
    console.error('[NIP-05] The name was not added to the profile:', error);
    return { status: 'failed' };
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

