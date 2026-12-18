import { describe, it, expect } from 'vitest';
import { get } from 'svelte/store';
import {
  APP_BANNER_COPY,
  APP_BANNER_CTA,
  APP_BANNER_DISMISSAL_MS,
  APP_BANNER_DISMISSED_KEY,
  APP_BANNER_DOCK_OWNER,
  appBannerOffer,
  detectBannerPlatform,
  dismissAppBanner,
  isAppBannerDismissed,
  isAppBannerRoute,
  isDismissalActive,
  isIosSafari,
  shouldDeferToSmartAppBanner,
  shouldShowAppBanner,
  type BannerStorage,
  type BannerVisibilityInput
} from './appBanner';
import {
  APP_STORE_URL,
  PLAY_STORE_URL,
  ZAPSTORE_URL,
  appStoreCampaignUrl,
  playStoreCampaignUrl
} from './appStores';
import { ANDROID_APP_URL } from './landing/meta';
import { bottomDockOccupiedByOther, setBottomDockClaim } from './stores/bottomDock';

const UA = {
  iphoneSafari:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
  iphoneChrome:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/138.0.7204.156 Mobile/15E148 Safari/604.1',
  iphoneInApp:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 390.0',
  ipadClassic:
    'Mozilla/5.0 (iPad; CPU OS 17_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.7 Mobile/15E148 Safari/604.1',
  // iPadOS and desktop Safari send the same string; only touch tells them apart.
  macSafari:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15',
  androidChrome:
    'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36',
  windowsChrome:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
  macChrome:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
  linuxFirefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
  windowsFirefox: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0'
};

class StorageStub implements BannerStorage {
  data = new Map<string, string>();
  throwOnGet = false;
  throwOnSet = false;
  getItem(key: string): string | null {
    if (this.throwOnGet) throw new Error('storage blocked');
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.throwOnSet) throw new Error('storage full');
    this.data.set(key, value);
  }
}

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 29, 12);

describe('detectBannerPlatform', () => {
  it('reads an iPhone as iOS', () => {
    expect(detectBannerPlatform({ userAgent: UA.iphoneSafari, maxTouchPoints: 5 })).toBe('ios');
    expect(detectBannerPlatform({ userAgent: UA.iphoneChrome, maxTouchPoints: 5 })).toBe('ios');
  });

  it('reads an iPad that says it is an iPad as iOS', () => {
    expect(detectBannerPlatform({ userAgent: UA.ipadClassic, maxTouchPoints: 5 })).toBe('ios');
  });

  it('reads an iPad that reports as a Mac as iOS, by its touch points', () => {
    expect(detectBannerPlatform({ userAgent: UA.macSafari, maxTouchPoints: 5 })).toBe('ios');
    expect(detectBannerPlatform({ userAgent: UA.macSafari, maxTouchPoints: 2 })).toBe('ios');
  });

  it('keeps a real Mac on desktop', () => {
    expect(detectBannerPlatform({ userAgent: UA.macSafari, maxTouchPoints: 0 })).toBe('desktop');
    // One touch point is not an iPad (the rule is more than one).
    expect(detectBannerPlatform({ userAgent: UA.macSafari, maxTouchPoints: 1 })).toBe('desktop');
    expect(detectBannerPlatform({ userAgent: UA.macSafari })).toBe('desktop');
    expect(detectBannerPlatform({ userAgent: UA.macChrome, maxTouchPoints: 0 })).toBe('desktop');
  });

  it('reads Android Chrome as Android, although its string also says Linux', () => {
    expect(detectBannerPlatform({ userAgent: UA.androidChrome, maxTouchPoints: 5 })).toBe(
      'android'
    );
  });

  it('reads desktop Chrome and Firefox as desktop', () => {
    expect(detectBannerPlatform({ userAgent: UA.windowsChrome, maxTouchPoints: 0 })).toBe(
      'desktop'
    );
    expect(detectBannerPlatform({ userAgent: UA.linuxFirefox, maxTouchPoints: 0 })).toBe('desktop');
    expect(detectBannerPlatform({ userAgent: UA.windowsFirefox, maxTouchPoints: 0 })).toBe(
      'desktop'
    );
    // A touchscreen Windows laptop is still a desktop.
    expect(detectBannerPlatform({ userAgent: UA.windowsChrome, maxTouchPoints: 10 })).toBe(
      'desktop'
    );
  });

  it('answers unknown for an empty or unrecognised user agent', () => {
    expect(detectBannerPlatform({ userAgent: '' })).toBe('unknown');
    expect(detectBannerPlatform({ userAgent: '   ' })).toBe('unknown');
    expect(detectBannerPlatform({ userAgent: null })).toBe('unknown');
    expect(detectBannerPlatform({})).toBe('unknown');
    expect(detectBannerPlatform({ userAgent: 'curl/8.7.1' })).toBe('unknown');
  });
});

describe('Smart App Banner interplay', () => {
  it('knows Safari from the other iOS browsers', () => {
    expect(isIosSafari({ userAgent: UA.iphoneSafari, maxTouchPoints: 5 })).toBe(true);
    expect(isIosSafari({ userAgent: UA.ipadClassic, maxTouchPoints: 5 })).toBe(true);
    expect(isIosSafari({ userAgent: UA.macSafari, maxTouchPoints: 5 })).toBe(true);
    expect(isIosSafari({ userAgent: UA.iphoneChrome, maxTouchPoints: 5 })).toBe(false);
    expect(isIosSafari({ userAgent: UA.iphoneInApp, maxTouchPoints: 5 })).toBe(false);
    expect(isIosSafari({ userAgent: UA.macSafari, maxTouchPoints: 0 })).toBe(false);
    expect(isIosSafari({ userAgent: UA.androidChrome, maxTouchPoints: 5 })).toBe(false);
  });

  it('steps aside only in iOS Safari, and only when the meta tag is there', () => {
    const safari = { userAgent: UA.iphoneSafari, maxTouchPoints: 5 };
    expect(shouldDeferToSmartAppBanner(safari, true)).toBe(true);
    expect(shouldDeferToSmartAppBanner(safari, false)).toBe(false);
    expect(
      shouldDeferToSmartAppBanner({ userAgent: UA.iphoneChrome, maxTouchPoints: 5 }, true)
    ).toBe(false);
    expect(
      shouldDeferToSmartAppBanner({ userAgent: UA.androidChrome, maxTouchPoints: 5 }, true)
    ).toBe(false);
    expect(shouldDeferToSmartAppBanner({ userAgent: UA.macSafari, maxTouchPoints: 0 }, true)).toBe(
      false
    );
  });
});

describe('isAppBannerRoute', () => {
  it('allows the public reading and recipe pages', () => {
    for (const path of [
      '/explore',
      '/explore/',
      '/recipes',
      '/reads',
      '/recipe/naddr1abc',
      '/r/naddr1abc',
      '/reads/naddr1abc',
      '/tag/breakfast',
      '/tag/breakfast/'
    ]) {
      expect(isAppBannerRoute(path), path).toBe(true);
    }
  });

  it('stays off everything else', () => {
    for (const path of [
      '/',
      '/downloads',
      '/login',
      '/onboarding',
      '/membership',
      '/membership/cook-plus-checkout',
      '/founders',
      '/terms',
      '/privacy',
      '/disclosure',
      '/sponsor-terms',
      '/child-safety',
      '/delete-account',
      '/pow',
      '/feed',
      '/user/npub1abc',
      '/note1abc',
      '/nevent1abc',
      '/explore/all',
      '/recipe',
      '/recipe/naddr1abc/edit',
      '/recipes/new',
      '/r',
      '/tag',
      '/settings',
      '/wallet',
      '/exploresomething',
      '/readsomething'
    ]) {
      expect(isAppBannerRoute(path), path).toBe(false);
    }
  });
});

describe('dismissal window', () => {
  it('lasts 30 days', () => {
    expect(APP_BANNER_DISMISSAL_MS).toBe(30 * DAY);
  });

  it('hides the banner when it was just dismissed', () => {
    expect(isDismissalActive(String(NOW), NOW)).toBe(true);
    expect(isDismissalActive(String(NOW - 1000), NOW)).toBe(true);
  });

  it('still hides it 29 days later', () => {
    expect(isDismissalActive(String(NOW - 29 * DAY), NOW)).toBe(true);
  });

  it('shows it again 31 days later', () => {
    expect(isDismissalActive(String(NOW - 31 * DAY), NOW)).toBe(false);
  });

  it('ends exactly at 30 days', () => {
    expect(isDismissalActive(String(NOW - 30 * DAY + 1), NOW)).toBe(true);
    expect(isDismissalActive(String(NOW - 30 * DAY), NOW)).toBe(false);
  });

  it('treats a missing, corrupt or future value as not dismissed', () => {
    for (const value of [
      null,
      undefined,
      '',
      'yes',
      'NaN',
      '{"at":1}',
      '-5',
      '1e400',
      '12.5',
      String(NOW + DAY)
    ]) {
      expect(isDismissalActive(value, NOW), String(value)).toBe(false);
    }
  });

  it('round-trips through storage under the documented key', () => {
    const storage = new StorageStub();
    expect(isAppBannerDismissed(storage, NOW)).toBe(false);
    expect(dismissAppBanner(storage, NOW)).toBe(true);
    expect(storage.data.get(APP_BANNER_DISMISSED_KEY)).toBe(String(NOW));
    expect(APP_BANNER_DISMISSED_KEY).toBe('appBannerDismissedAt');
    expect(isAppBannerDismissed(storage, NOW + 29 * DAY)).toBe(true);
    expect(isAppBannerDismissed(storage, NOW + 31 * DAY)).toBe(false);
  });

  it('reads a corrupt stored value as not dismissed', () => {
    const storage = new StorageStub();
    storage.data.set(APP_BANNER_DISMISSED_KEY, 'not-a-time');
    expect(isAppBannerDismissed(storage, NOW)).toBe(false);
  });

  it('survives storage that throws or is missing', () => {
    const storage = new StorageStub();
    storage.data.set(APP_BANNER_DISMISSED_KEY, String(NOW));
    storage.throwOnGet = true;
    storage.throwOnSet = true;
    expect(isAppBannerDismissed(storage, NOW)).toBe(false);
    expect(dismissAppBanner(storage, NOW)).toBe(false);
    expect(isAppBannerDismissed(null, NOW)).toBe(false);
    expect(dismissAppBanner(undefined, NOW)).toBe(false);
  });
});

describe('store links', () => {
  it('keeps the listings in one place', () => {
    expect(APP_STORE_URL).toBe('https://apps.apple.com/us/app/zap-cooking/id6757363819');
    expect(PLAY_STORE_URL).toBe('https://play.google.com/store/apps/details?id=cooking.zap.app');
    expect(ZAPSTORE_URL).toBe('https://zapstore.dev/apps/cooking.zap.app');
    expect(ANDROID_APP_URL).toBe(PLAY_STORE_URL);
  });

  it('tags the Play link with the banner referrer', () => {
    expect(playStoreCampaignUrl('web-banner')).toBe(
      'https://play.google.com/store/apps/details?id=cooking.zap.app&referrer=utm_source%3Dzapcooking%26utm_medium%3Dweb-banner'
    );
  });

  it('tags the App Store link fully when there is a provider token', () => {
    expect(appStoreCampaignUrl('web-banner', '123456')).toBe(
      'https://apps.apple.com/app/apple-store/id6757363819?pt=123456&ct=web-banner&mt=8'
    );
  });

  it('leaves the App Store link untagged when there is no provider token', () => {
    for (const token of ['', '   ']) {
      const url = appStoreCampaignUrl('web-banner', token);
      expect(url).toBe(APP_STORE_URL);
      expect(url).not.toMatch(/[?&](pt|ct|mt)=/);
    }
  });
});

describe('appBannerOffer', () => {
  it('uses the specified copy', () => {
    expect(APP_BANNER_COPY).toBe('Zap Cooking is in your pocket now — iPhone & Android.');
    expect(APP_BANNER_CTA).toBe('Get the app');
  });

  it('offers iOS the App Store only', () => {
    const offer = appBannerOffer('ios');
    expect(offer.primary).toEqual({
      href: appStoreCampaignUrl('web-banner'),
      label: 'Get the app',
      external: true
    });
    expect(offer.primary?.href).toContain('apps.apple.com');
    expect(offer.secondary).toBeNull();
    expect(offer.showQr).toBe(false);
  });

  it('offers Android Google Play first and Zapstore second, untagged', () => {
    const offer = appBannerOffer('android');
    expect(offer.primary).toEqual({
      href: playStoreCampaignUrl('web-banner'),
      label: 'Get the app',
      external: true
    });
    expect(offer.secondary).toEqual({
      href: ZAPSTORE_URL,
      label: 'or get it on Zapstore',
      external: true
    });
    expect(offer.showQr).toBe(false);
  });

  it('offers desktop a QR code and the downloads page', () => {
    const offer = appBannerOffer('desktop');
    expect(offer.primary).toBeNull();
    expect(offer.secondary).toEqual({
      href: '/downloads',
      label: 'See all downloads',
      external: false
    });
    expect(offer.showQr).toBe(true);
  });

  it('sends an unknown device to the downloads page', () => {
    const offer = appBannerOffer('unknown');
    expect(offer.primary).toEqual({ href: '/downloads', label: 'Get the app', external: false });
    expect(offer.secondary).toBeNull();
    expect(offer.showQr).toBe(false);
  });
});

describe('shouldShowAppBanner', () => {
  const showing: BannerVisibilityInput = {
    enabled: true,
    pathname: '/explore',
    dismissed: false,
    deferToSmartAppBanner: false,
    otherDockOwner: false,
    streamDockVisible: false,
    overlayOpen: false
  };

  it('shows on an allowed page when nothing is in the way', () => {
    expect(shouldShowAppBanner(showing)).toBe(true);
  });

  it('is off when the flag is off', () => {
    expect(shouldShowAppBanner({ ...showing, enabled: false })).toBe(false);
  });

  it('is off outside the allowed pages', () => {
    expect(shouldShowAppBanner({ ...showing, pathname: '/downloads' })).toBe(false);
    expect(shouldShowAppBanner({ ...showing, pathname: '/feed' })).toBe(false);
  });

  it('is off once dismissed, and where Apple draws its own banner', () => {
    expect(shouldShowAppBanner({ ...showing, dismissed: true })).toBe(false);
    expect(shouldShowAppBanner({ ...showing, deferToSmartAppBanner: true })).toBe(false);
  });

  it('gives way to another bar, the stream player and any overlay', () => {
    expect(shouldShowAppBanner({ ...showing, otherDockOwner: true })).toBe(false);
    expect(shouldShowAppBanner({ ...showing, streamDockVisible: true })).toBe(false);
    expect(shouldShowAppBanner({ ...showing, overlayOpen: true })).toBe(false);
  });
});

describe('bottomDockOccupiedByOther', () => {
  it('ignores the banner’s own claim and sees everyone else’s', () => {
    const other = bottomDockOccupiedByOther(APP_BANNER_DOCK_OWNER);
    const seen: boolean[] = [];
    const stop = other.subscribe((value) => seen.push(value));

    setBottomDockClaim(APP_BANNER_DOCK_OWNER, true);
    expect(get(other)).toBe(false);
    setBottomDockClaim('cook-plus-promo-bar', true);
    expect(get(other)).toBe(true);
    setBottomDockClaim(APP_BANNER_DOCK_OWNER, false);
    expect(get(other)).toBe(true);
    setBottomDockClaim('cook-plus-promo-bar', false);
    expect(get(other)).toBe(false);

    stop();
    expect(seen).toEqual([false, true, false]);
  });
});
