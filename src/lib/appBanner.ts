/**
 * "Get the app" banner: which device the visitor is on, where the banner
 * may show, and how long a dismissal lasts.
 *
 * Pure logic with no Svelte or DOM imports, so every rule is unit-tested.
 * The component (`AppBanner.svelte`) reads the browser, feeds these
 * functions and draws the result. Nothing here or there leaves the device:
 * the only thing stored is the time the banner was dismissed.
 */

import {
  DOWNLOADS_PATH,
  ZAPSTORE_URL,
  appStoreCampaignUrl,
  playStoreCampaignUrl
} from '$lib/appStores';

// ── Platform ─────────────────────────────────────────────────────

export type BannerPlatform = 'ios' | 'android' | 'desktop' | 'unknown';

/** The parts of `navigator` the detection reads. */
export interface BannerDevice {
  userAgent?: string | null;
  maxTouchPoints?: number | null;
}

/**
 * Which store the visitor's device can install from.
 *
 * iPadOS asks for desktop sites by default and then reports itself as a
 * Mac; a Mac with more than one touch point is an iPad.
 */
export function detectBannerPlatform(device: BannerDevice): BannerPlatform {
  const ua = device.userAgent ?? '';
  if (!ua.trim()) return 'unknown';
  if (/iPhone|iPad|iPod/.test(ua)) return 'ios';
  if (/Macintosh/.test(ua) && (device.maxTouchPoints ?? 0) > 1) return 'ios';
  if (/Android/.test(ua)) return 'android';
  if (/Windows NT|Macintosh|CrOS|X11|Linux/.test(ua)) return 'desktop';
  return 'unknown';
}

/**
 * Safari itself on iOS or iPadOS. Other iOS browsers and in-app browsers
 * carry their own token, and none of them draw Apple's Smart App Banner.
 */
export function isIosSafari(device: BannerDevice): boolean {
  if (detectBannerPlatform(device) !== 'ios') return false;
  const ua = device.userAgent ?? '';
  if (!/Safari\//.test(ua)) return false;
  return !/CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|GSA\/|DuckDuckGo|YaBrowser/.test(ua);
}

/**
 * The one check that keeps two banners off the screen. When the page
 * carries Apple's `apple-itunes-app` meta tag, Safari on iOS draws its own
 * Smart App Banner, so ours stays away there.
 */
export function shouldDeferToSmartAppBanner(
  device: BannerDevice,
  smartAppBannerTagPresent: boolean
): boolean {
  return smartAppBannerTagPresent && isIosSafari(device);
}

// ── Routes ───────────────────────────────────────────────────────

/**
 * An allowlist: the banner shows on these pages and nowhere else, so a new
 * route is out until someone adds it here.
 */
export function isAppBannerRoute(pathname: string): boolean {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (path === '/explore' || path === '/recipes' || path === '/reads') return true;
  return /^\/(recipe|r|reads|tag)\/[^/]+$/.test(path);
}

// ── Dismissal ────────────────────────────────────────────────────

export const APP_BANNER_DISMISSED_KEY = 'appBannerDismissedAt';
export const APP_BANNER_DISMISSAL_MS = 30 * 24 * 60 * 60 * 1000;
/** Name under which the banner claims the bottom dock (see $lib/stores/bottomDock). */
export const APP_BANNER_DOCK_OWNER = 'app-banner';

export interface BannerStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Whether a stored dismissal still hides the banner. Anything that is not
 * a past timestamp inside the window (a missing, corrupt or future value)
 * counts as not dismissed.
 */
export function isDismissalActive(stored: string | null | undefined, now: number): boolean {
  if (typeof stored !== 'string' || !/^\d+$/.test(stored.trim())) return false;
  const dismissedAt = Number(stored);
  if (!Number.isFinite(dismissedAt) || dismissedAt > now) return false;
  return now - dismissedAt < APP_BANNER_DISMISSAL_MS;
}

/** Safe when storage is missing or throws (private mode, blocked cookies). */
export function isAppBannerDismissed(
  storage: BannerStorage | null | undefined,
  now: number
): boolean {
  if (!storage) return false;
  try {
    return isDismissalActive(storage.getItem(APP_BANNER_DISMISSED_KEY), now);
  } catch {
    return false;
  }
}

/** Records the dismissal. Returns false when it could not be stored. */
export function dismissAppBanner(storage: BannerStorage | null | undefined, now: number): boolean {
  if (!storage) return false;
  try {
    storage.setItem(APP_BANNER_DISMISSED_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

// ── What the banner offers ───────────────────────────────────────

export const APP_BANNER_CAMPAIGN = 'web-banner';
export const APP_BANNER_COPY = 'Zap Cooking is in your pocket now — iPhone & Android.';
export const APP_BANNER_CTA = 'Get the app';

export interface BannerLink {
  href: string;
  label: string;
  /** Store listings open outside the app; /downloads stays inside it. */
  external: boolean;
}

export interface BannerOffer {
  /** The main button. Desktop has none: the QR code is the way in. */
  primary: BannerLink | null;
  /** A quieter text link beside or under the main button. */
  secondary: BannerLink | null;
  /** Desktop only: a QR code to scan with the phone. */
  showQr: boolean;
}

export function appBannerOffer(platform: BannerPlatform): BannerOffer {
  switch (platform) {
    case 'ios':
      return {
        primary: {
          href: appStoreCampaignUrl(APP_BANNER_CAMPAIGN),
          label: APP_BANNER_CTA,
          external: true
        },
        secondary: null,
        showQr: false
      };
    case 'android':
      return {
        primary: {
          href: playStoreCampaignUrl(APP_BANNER_CAMPAIGN),
          label: APP_BANNER_CTA,
          external: true
        },
        secondary: { href: ZAPSTORE_URL, label: 'or get it on Zapstore', external: true },
        showQr: false
      };
    case 'desktop':
      return {
        primary: null,
        secondary: { href: DOWNLOADS_PATH, label: 'See all downloads', external: false },
        showQr: true
      };
    default:
      return {
        primary: { href: DOWNLOADS_PATH, label: APP_BANNER_CTA, external: false },
        secondary: null,
        showQr: false
      };
  }
}

// ── Visibility ───────────────────────────────────────────────────

export interface BannerVisibilityInput {
  /** PUBLIC_APP_BANNER_ENABLED for this deployment. */
  enabled: boolean;
  pathname: string;
  dismissed: boolean;
  /** Apple's Smart App Banner is on this page for this browser. */
  deferToSmartAppBanner: boolean;
  /** Another bar holds the bottom dock (the Cook+ bar, a sticky CTA). */
  otherDockOwner: boolean;
  /** The floating stream player is on screen. */
  streamDockVisible: boolean;
  /** A modal, drawer or composer is open. */
  overlayOpen: boolean;
}

/** The banner always gives way: it never stacks with another bar. */
export function shouldShowAppBanner(input: BannerVisibilityInput): boolean {
  if (!input.enabled) return false;
  if (!isAppBannerRoute(input.pathname)) return false;
  if (input.dismissed || input.deferToSmartAppBanner) return false;
  return !input.otherDockOwner && !input.streamDockVisible && !input.overlayOpen;
}
