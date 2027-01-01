/**
 * Shared membership validation for Nourish API endpoints.
 * Fail-closed: requires valid pubkey and active membership when enabled.
 */

import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { verifyNip98 } from '$lib/nip98.server';
import { safeErrorSummary } from '$lib/server/ai';
import { isMembershipFlagEnabled } from '$lib/server/ai/rateLimits.server';

/** Is the membership gate on for this deployment? */
export function isMembershipEnabled(platform: any): boolean {
	return isMembershipFlagEnabled(platform);
}

/**
 * Who is calling? Identity comes from a NIP-98 signature over this exact
 * request (method, URL, body hash), never from a `pubkey` field in the body.
 *
 * Returns the verified pubkey, a 401 Response when the signature is missing
 * or invalid, or a 503 Response outside local development if membership
 * gating is not enabled.
 */
export async function authenticateNourish(
	request: Request,
	bodyBytes: Uint8Array,
	platform: any
): Promise<{ pubkey: string | null } | Response> {
	if (!isMembershipEnabled(platform)) {
		if (!import.meta.env.DEV) {
			console.error('[Nourish] MEMBERSHIP_ENABLED is not true');
			return json(
				{
					success: false,
					code: 'TRY_AGAIN',
					error: 'Membership service unavailable. Please try again shortly.'
				},
				{ status: 503 }
			);
		}
		return { pubkey: null };
	}
	const verification = await verifyNip98(request, { bodyBytes });
	if (!verification.ok) {
		console.warn(`[Nourish] NIP-98 rejected (${verification.reason})`);
		return json({ success: false, error: 'Authentication required' }, { status: 401 });
	}
	return { pubkey: verification.pubkey };
}

/**
 * Validate membership for a Nourish API request.
 * Returns a JSON error Response if validation fails, or null if the user is authorized.
 */
export async function requireMembership(
	pubkey: unknown,
	platform: any
): Promise<Response | null> {
	if (!isMembershipEnabled(platform)) {
		if (!import.meta.env.DEV) {
			console.error('[Nourish] MEMBERSHIP_ENABLED is not true');
			return json(
				{
					success: false,
					code: 'TRY_AGAIN',
					error: 'Membership service unavailable. Please try again shortly.'
				},
				{ status: 503 }
			);
		}
		return null;
	}

	if (typeof pubkey !== 'string' || pubkey.trim().length === 0) {
		return json(
			{ success: false, error: 'A valid pubkey is required for Nourish' },
			{ status: 400 }
		);
	}

	const API_SECRET = (platform?.env as any)?.RELAY_API_SECRET || env.RELAY_API_SECRET;
	if (!API_SECRET) {
		console.error('[Nourish] Membership API secret is missing');
		return json(
			{
				success: false,
				code: 'TRY_AGAIN',
				error: 'Membership service unavailable. Please try again shortly.'
			},
			{ status: 503 }
		);
	}

	try {
		const { checkMembership } = await import('$lib/membershipApi.server');
		const membership = await checkMembership(pubkey, API_SECRET);
		if (membership.state === 'unknown') {
			console.error('[Nourish] Membership check unavailable');
			return json(
				{
					success: false,
					code: 'TRY_AGAIN',
					error: 'Unable to verify membership at this time. Please try again shortly.'
				},
				{ status: 503 }
			);
		}
		if (membership.state !== 'active') {
			return json(
				{ success: false, error: 'Premium membership required for Nourish' },
				{ status: 403 }
			);
		}
	} catch (err) {
		console.error('[Nourish] Error checking membership:', safeErrorSummary(err));
		return json(
			{
				success: false,
				code: 'TRY_AGAIN',
				error: 'Unable to verify membership at this time. Please try again shortly.'
			},
			{ status: 503 }
		);
	}

	return null;
}
