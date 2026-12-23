import { writable } from 'svelte/store';

/** The page's full "not saved" notice. The short status's View goes to it. */
export const NOTICE_ID = 'kitchen-save-notice';
export const noticeOnScreen = writable(false);

/** On that notice. Says whether it can be seen, so the short status isn't shown as well. */
export function watchNotice(node: HTMLElement) {
  noticeOnScreen.set(true);
  const observer = new IntersectionObserver(([entry]) => noticeOnScreen.set(entry.isIntersecting));
  observer.observe(node);
  return {
    destroy() {
      observer.disconnect();
      noticeOnScreen.set(false);
    }
  };
}
