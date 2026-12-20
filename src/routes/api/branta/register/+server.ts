/**
 * Branta Payment Registration Endpoint
 *
 * POST /api/branta/register
 * Registers a payment address/invoice with Branta Guardrail
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { registerPayment, isBrantaConfigured } from '$lib/brantaService.server';
import { DestinationType } from '@branta-ops/branta';
import { countRequest } from '$lib/rateCounter.server';

const ALLOWED_DESTINATION_TYPES: ReadonlyArray<DestinationType> = [
	DestinationType.BitcoinAddress,
	DestinationType.Bolt11
];

export const POST: RequestHandler = async ({ request, platform, getClientAddress }) => {
	// Check if Branta is configured
	if (!isBrantaConfigured(platform)) {
		return json({ success: false, error: 'Branta not configured' }, { status: 503 });
	}

	// Per-IP cap. These proxy to Branta's API on our API key, so an
	// unbounded caller spends our quota (and could be used to probe
	// addresses through us). Tighter than /api/shorten because legitimate
	// use is a few payments per session, not bulk.
	let ip = '127.0.0.1';
	try {
		ip = getClientAddress();
	} catch {
		// No client address available — use the loopback bucket rather
		// than failing the request.
	}
	const refused = await countRequest(platform?.env?.SCHEDULER_DB, {
		ip,
		scope: 'branta-register',
		perHour: 5,
		perDay: 20
	});
	if (refused === 'unavailable') {
		return json({ success: false, error: 'try again soon' }, { status: 503 });
	}
	if (refused) {
		return json({ success: false, ...refused }, { status: 429 });
	}

	try {
		const body = await request.json();
		const { paymentString, ttl, description, metadata, destinationType } = body;

		if (!paymentString || typeof paymentString !== 'string' || paymentString.trim().length === 0) {
			return json({ success: false, error: 'paymentString is required' }, { status: 400 });
		}

		let validatedDestinationType: DestinationType | undefined;
		if (destinationType !== undefined && destinationType !== null) {
			if (
				typeof destinationType !== 'string' ||
				!ALLOWED_DESTINATION_TYPES.includes(destinationType as DestinationType)
			) {
				return json(
					{ success: false, error: 'invalid destinationType' },
					{ status: 400 }
				);
			}
			validatedDestinationType = destinationType as DestinationType;
		}

		const result = await registerPayment(
			paymentString,
			typeof ttl === 'number' ? ttl : undefined,
			typeof description === 'string' ? description : undefined,
			typeof metadata === 'object' ? metadata : undefined,
			validatedDestinationType,
			platform
		);

		if (result.success) {
			return json({ success: true, verifyUrl: result.verifyUrl, secret: result.secret, encryptedDestination: result.encryptedDestination });
		}

		return json({ success: false, error: result.error }, { status: 500 });
	} catch (error) {
		console.error('[Branta API] Registration error:', error);
		return json(
			{ success: false, error: error instanceof Error ? error.message : 'Unknown error' },
			{ status: 500 }
		);
	}
};
