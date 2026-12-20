import { browser } from '$app/environment';
import { writable } from 'svelte/store';

export interface WotSpamSettings {
  /** Whether the local nspam reply-spam classifier hides stranger spam replies. */
  nspamEnabled: boolean;
  /** Whether Web of Trust score filtering is enabled for feeds/replies/notifications. */
  wotFilterEnabled: boolean;
  /** Minimum WoT score (0-100) when WoT filtering is active. */
  wotMinScore: number;
}

const STORAGE_KEY = 'nostrcooking_wot_spam_settings_v1';

export const DEFAULT_WOT_SPAM_SETTINGS: WotSpamSettings = {
  nspamEnabled: true,
  wotFilterEnabled: false,
  wotMinScore: 10
};

function sanitize(raw: unknown): WotSpamSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_WOT_SPAM_SETTINGS };
  const obj = raw as Partial<WotSpamSettings>;
  const score = typeof obj.wotMinScore === 'number' && Number.isFinite(obj.wotMinScore)
    ? Math.max(0, Math.min(100, Math.round(obj.wotMinScore)))
    : DEFAULT_WOT_SPAM_SETTINGS.wotMinScore;
  return {
    nspamEnabled:
      typeof obj.nspamEnabled === 'boolean'
        ? obj.nspamEnabled
        : DEFAULT_WOT_SPAM_SETTINGS.nspamEnabled,
    wotFilterEnabled:
      typeof obj.wotFilterEnabled === 'boolean'
        ? obj.wotFilterEnabled
        : DEFAULT_WOT_SPAM_SETTINGS.wotFilterEnabled,
    wotMinScore: score
  };
}

function loadSettings(): WotSpamSettings {
  if (!browser) return { ...DEFAULT_WOT_SPAM_SETTINGS };
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return { ...DEFAULT_WOT_SPAM_SETTINGS };
    return sanitize(JSON.parse(saved));
  } catch {
    return { ...DEFAULT_WOT_SPAM_SETTINGS };
  }
}

export const wotSpamSettings = writable<WotSpamSettings>(loadSettings());

export function updateWotSpamSettings(patch: Partial<WotSpamSettings>): WotSpamSettings {
  let next: WotSpamSettings = { ...DEFAULT_WOT_SPAM_SETTINGS };
  wotSpamSettings.update((curr) => {
    next = sanitize({ ...curr, ...patch });
    return next;
  });
  if (browser) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage full or disabled; keep in-memory state.
    }
  }
  return next;
}
