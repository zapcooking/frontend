/** Which of our apps a report came from. The privacy page says we keep this. */
export const REPORT_APPS = ['web', 'android', 'ios'] as const;
export type ReportApp = (typeof REPORT_APPS)[number];

export const REPORT_APP_NAMES: Record<ReportApp, string> = {
  web: 'website',
  android: 'Android app',
  ios: 'iPhone app'
};

/** Anything else is left out, and never a reason to refuse a report. */
export const readReportApp = (value: unknown): ReportApp | undefined =>
  REPORT_APPS.find((app) => app === value);
