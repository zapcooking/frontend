/**
 * Keyboard focus for a window: it moves in when the window opens, Tab stays inside, and it goes
 * back to whatever opened the window when it closes. The node needs `tabindex="-1"`, so a phone
 * doesn't open its keyboard.
 */
const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function dialogFocus(node: HTMLElement) {
  const opener = document.activeElement as HTMLElement | null;
  node.focus();

  function onKeydown(event: KeyboardEvent) {
    if (event.key !== 'Tab') return;
    const inside = [...node.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (inside.length === 0) return event.preventDefault();
    const [first, last] = [inside[0], inside[inside.length - 1]];
    const at = document.activeElement as HTMLElement;
    // Focus can also be on the window itself or its heading.
    if (event.shiftKey ? at === first || !inside.includes(at) : at === last) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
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
