<script lang="ts">
  /**
   * The scrollbar of a rounded dialog that scrolls. The browser's own runs the
   * dialog's full height, into its corners and down past a footer docked at its
   * end, and a styled one takes a strip of the width. This one lies over the
   * padding and stops short of both; `--dialog-scroll-end` on the dialog is the
   * room to leave at the bottom. Wheel, touch and keys scroll as ever.
   */
  export let dialog: HTMLElement;

  const INSET = 24; // the corner's radius
  const LEAST = 32;
  let shown = false;
  let top = 0;
  let height = 0;
  let right = 0;
  /** Pixels scrolled for each pixel the thumb moves. */
  let ratio = 1;
  let drag: { y: number; from: number } | null = null;

  function update() {
    const { scrollTop, scrollHeight, clientHeight } = dialog;
    const room = scrollHeight - clientHeight;
    shown = room > 1;
    if (!shown) return;
    const cs = getComputedStyle(dialog);
    const end = parseFloat(cs.getPropertyValue('--dialog-scroll-end')) || INSET;
    const track = Math.max(LEAST, clientHeight - INSET - end);
    height = Math.max(LEAST, (track * clientHeight) / scrollHeight);
    ratio = room / Math.max(1, track - height);
    right = -(parseFloat(cs.paddingRight) || 0);
    // What sticks stays inside the dialog's padding, wherever it is scrolled to.
    top = INSET + scrollTop / ratio - (parseFloat(cs.paddingTop) || 0);
  }

  function grab(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault(); // the editor keeps the caret
    drag = { y: e.clientY, from: dialog.scrollTop };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  }
  function move(e: PointerEvent) {
    if (drag) dialog.scrollTop = drag.from + (e.clientY - drag.y) * ratio;
  }

  function follow(self: HTMLElement) {
    update();
    dialog.addEventListener('scroll', update, { passive: true });
    const sizes = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    sizes?.observe(dialog);
    for (const child of dialog.children) if (child !== self) sizes?.observe(child);
    // What floats over the page (a menu, a list of names) adds room to scroll, and
    // takes it away again, with nothing in the dialog changing size.
    let frame = 0;
    const changes = new MutationObserver((records) => {
      if (frame || records.every((r) => self.contains(r.target))) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    });
    changes.observe(dialog, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
    return {
      destroy() {
        changes.disconnect();
        cancelAnimationFrame(frame);
        dialog.removeEventListener('scroll', update);
        sizes?.disconnect();
      }
    };
  }
</script>

<div use:follow class="dialog-scrollbar" aria-hidden="true">
  {#if shown}
    <div
      class="thumb"
      class:dragging={drag !== null}
      style="top: {top}px; height: {height}px; right: {right}px"
      on:pointerdown={grab}
      on:pointermove={move}
      on:pointerup={() => (drag = null)}
      on:pointercancel={() => (drag = null)}
    ></div>
  {/if}
</div>

<style>
  .dialog-scrollbar {
    position: sticky;
    top: 0;
    height: 0;
    flex: none;
    z-index: 6;
  }
  .thumb {
    position: absolute;
    width: 13px;
    touch-action: none;
  }
  .thumb::before {
    content: '';
    position: absolute;
    inset: 0 4px;
    border-radius: 9999px;
    background: var(--color-text-primary);
    opacity: 0.28;
    transition: opacity 0.15s;
  }
  .thumb:hover::before,
  .thumb.dragging::before {
    opacity: 0.5;
  }
  /* A phone's dialog is the whole screen, and its own bar fits that. */
  @media (max-width: 767.98px) {
    .dialog-scrollbar {
      display: none;
    }
  }
</style>
