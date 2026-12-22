/**
 * For a "yes" button that appears on its own, where the person may still be
 * tapping what was there before. A press counts only when it starts after the
 * button has been still for a moment; an earlier one starts the wait again.
 * Holding a key down doesn't count either.
 *
 * Svelte action: `<button use:deliberatePress={onYes}>`, in place of `on:click`.
 */
export const PRESS_WAIT_MS = 1000;

export function deliberatePress(node: HTMLElement, onPress: () => void) {
  let ready = false;
  /** Whether the press now under way started when it could count. */
  let counts = true;
  let timer: ReturnType<typeof setTimeout>;

  // aria-disabled, not disabled: a disabled button doesn't reliably report
  // where a press started, and it would drop keyboard focus.
  function wait() {
    ready = false;
    node.setAttribute('aria-disabled', 'true');
    clearTimeout(timer);
    timer = setTimeout(() => {
      ready = true;
      node.removeAttribute('aria-disabled');
    }, PRESS_WAIT_MS);
  }

  function onPointerDown() {
    counts = ready;
    if (!ready) wait();
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    counts = ready && !event.repeat;
    if (!ready) wait();
  }

  function onClick() {
    const yes = ready && counts;
    counts = true;
    if (yes) onPress();
    else if (!ready) wait();
  }

  wait();
  node.addEventListener('pointerdown', onPointerDown);
  node.addEventListener('keydown', onKeyDown);
  node.addEventListener('click', onClick);

  return {
    update(next: () => void) {
      onPress = next;
    },
    destroy() {
      clearTimeout(timer);
      node.removeEventListener('pointerdown', onPointerDown);
      node.removeEventListener('keydown', onKeyDown);
      node.removeEventListener('click', onClick);
    }
  };
}
