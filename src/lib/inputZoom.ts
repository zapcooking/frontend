/**
 * iOS zooms in when a text box with text smaller than 16px is tapped, and stays there.
 * Our own boxes are large enough. Bitcoin Connect's aren't, and its styles can't be
 * reached from here.
 */
const isIOS = () =>
  /iP(hone|ad|od)/.test(navigator.userAgent) ||
  // An iPad says it's a Mac.
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

let before: string | null = null;

/** While `hold` is on, iOS doesn't zoom in by itself. Only there: Android would stop pinching too. */
export function holdInputZoom(hold: boolean): void {
  const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (!viewport || !isIOS() || hold === (before !== null)) return;
  if (hold) {
    before = viewport.content;
    viewport.content = `${before}, maximum-scale=1`;
  } else {
    viewport.content = before!;
    before = null;
  }
}
