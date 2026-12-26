/**
 * Keyboard focus for a window: it moves in when the window opens, Tab stays inside, and it goes
 * back to whatever opened the window when it closes. The node needs `tabindex="-1"`, so a phone
 * doesn't open its keyboard. Every Tab is moved here, not only at the ends: Safari's own Tab skips
 * buttons and links, so it would leave from the last text box.
 */
const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function dialogFocus(node: HTMLElement) {
  const opener = document.activeElement as HTMLElement | null;
  node.focus();

  function onKeydown(event: KeyboardEvent) {
    if (event.key !== 'Tab' || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const inside = [...node.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const step = event.shiftKey ? -1 : 1;
    // Focus can also be on the window itself or its heading: then start from either end.
    let at = inside.indexOf(document.activeElement as HTMLElement);
    if (at < 0 && event.shiftKey) at = 0;
    for (let tries = 0; tries < inside.length; tries++) {
      at = (at + step + inside.length) % inside.length;
      inside[at].focus();
      if (document.activeElement === inside[at]) return; // A hidden one doesn't take focus.
    }
  }

  node.addEventListener('keydown', onKeydown);
  return {
    destroy() {
      node.removeEventListener('keydown', onKeydown);
      if (opener?.isConnected) opener.focus();
    }
  };
}
