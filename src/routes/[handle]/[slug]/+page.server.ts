import { openVanityLink } from '$lib/vanityLink.server';

/** zap.cooking/<handle>/<slug>. The rules are in $lib/vanityLink.server. */
export const load = openVanityLink;
