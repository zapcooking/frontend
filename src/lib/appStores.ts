/**
 * Where the native apps live. The one place a store URL is written down:
 * the /downloads page, the landing page's JSON-LD and the "Get the app"
 * banner all read from here.
 *
 * Campaign links let installs be counted in the store consoles. They carry
 * a fixed label for the surface that sent the visitor and nothing about
 * the visitor.
 */

export const APP_STORE_ID = '6757363819';

/** The App Store listing (iPhone and iPad). */
export const APP_STORE_URL = `https://apps.apple.com/us/app/zap-cooking/id${APP_STORE_ID}`;

/** The Google Play listing. No `hl`: Play picks the visitor's language. */
export const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=cooking.zap.app';

/** The Zapstore listing (Android, the Nostr-native app store). */
export const ZAPSTORE_URL = 'https://zapstore.dev/apps/cooking.zap.app';

export const DOWNLOADS_PATH = '/downloads';
/** Absolute, for places that leave the site (the banner's QR code). */
export const DOWNLOADS_URL = `https://zap.cooking${DOWNLOADS_PATH}`;

/**
 * App Store Connect provider token (`pt`). App Analytics only attributes a
 * campaign link that carries it, so while this is empty the App Store link
 * is the plain listing with no campaign parameters at all.
 *
 * TODO: fill in the provider token from App Store Connect.
 */
export const APP_STORE_PROVIDER_TOKEN = '';

/**
 * The App Store link for a campaign. Without a provider token this is the
 * plain listing: a link tagged with `ct` alone would look tracked and
 * count nothing.
 */
export function appStoreCampaignUrl(
  campaign: string,
  providerToken: string = APP_STORE_PROVIDER_TOKEN
): string {
  const token = providerToken.trim();
  if (!token) return APP_STORE_URL;
  const query = `pt=${encodeURIComponent(token)}&ct=${encodeURIComponent(campaign)}&mt=8`;
  return `https://apps.apple.com/app/apple-store/id${APP_STORE_ID}?${query}`;
}

/** The Google Play link with an install referrer naming the surface. */
export function playStoreCampaignUrl(medium: string): string {
  const referrer = `utm_source=zapcooking&utm_medium=${medium}`;
  return `${PLAY_STORE_URL}&referrer=${encodeURIComponent(referrer)}`;
}
