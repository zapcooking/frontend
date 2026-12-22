/**
 * Calls `change` with true while any part of the element is on screen, and false when it isn't or
 * is removed. Without IntersectionObserver it counts as on screen until it's removed.
 */
export function onScreen(node: Element, change: (isOnScreen: boolean) => void) {
  let observer: IntersectionObserver | undefined;
  if (typeof IntersectionObserver === 'undefined') change(true);
  else {
    // The last entry is the newest: a quick scroll can report more than one.
    observer = new IntersectionObserver((entries) =>
      change(entries[entries.length - 1].isIntersecting)
    );
    observer.observe(node);
  }
  return {
    destroy() {
      observer?.disconnect();
      change(false);
    }
  };
}
