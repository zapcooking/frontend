/**
 * The activity chart's one setting across the notifications tab's tabs: which range it
 * shows and whether it is open. Read once at load so the first paint matches the last visit.
 */
import { writable } from 'svelte/store';
import { browser } from '$app/environment';
import type { ActivityPeriod } from './notificationActivityChart';

export interface ActivityChartPrefs {
  period: ActivityPeriod;
  open: boolean;
}

const STORAGE_KEY = 'zc_notification_activity_chart';
const DEFAULTS: ActivityChartPrefs = { period: '24h', open: true };

function getInitialValue(): ActivityChartPrefs {
  if (!browser) return DEFAULTS;
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      return {
        period: saved.period === '7d' ? '7d' : '24h',
        open: typeof saved.open === 'boolean' ? saved.open : DEFAULTS.open
      };
    }
  } catch (error) {
    console.error('Failed to load the activity chart setting:', error);
  }
  return DEFAULTS;
}

function createActivityChartPrefsStore() {
  let current = getInitialValue();
  const { subscribe, set } = writable<ActivityChartPrefs>(current);

  const save = (next: ActivityChartPrefs) => {
    if (!browser) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch (error) {
      console.error('Failed to save the activity chart setting:', error);
    }
  };

  return {
    subscribe,
    /** Picks a range. A closed chart opens on it. */
    setPeriod: (period: ActivityPeriod) => {
      current = { period, open: true };
      set(current);
      save(current);
    },
    toggleOpen: () => {
      current = { ...current, open: !current.open };
      set(current);
      save(current);
    }
  };
}

export const activityChartPrefs = createActivityChartPrefsStore();
