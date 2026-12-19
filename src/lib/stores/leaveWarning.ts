/**
 * The browser's own "Leave site?" question, shown only while something isn't
 * saved. Call `update` when that may have changed. The listener is removed when
 * there's nothing to lose, because some browsers reload a page that has one
 * instead of keeping it ready for the Back button.
 */
export function createLeaveWarning(hasUnsaved: () => boolean, beforeAsking?: () => void) {
  const ask = (event: BeforeUnloadEvent) => {
    if (!hasUnsaved()) return;
    beforeAsking?.();
    event.preventDefault();
    // Some browsers only ask when this is set.
    event.returnValue = true;
  };
  const stop = () => {
    if (typeof window !== 'undefined') window.removeEventListener('beforeunload', ask);
  };
  return {
    update(): void {
      if (!hasUnsaved()) stop();
      else if (typeof window !== 'undefined') window.addEventListener('beforeunload', ask);
    },
    stop
  };
}
