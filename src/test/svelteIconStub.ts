/**
 * Minimal Svelte 4 component stub for `phosphor-svelte/lib/*` icons under
 * Vitest (which runs without the Svelte compiler plugin).
 */
export default class SvelteIconStub {
  private el: HTMLSpanElement | null = null;

  constructor(opts?: { target?: HTMLElement }) {
    if (opts?.target && typeof document !== 'undefined') {
      this.el = document.createElement('span');
      this.el.setAttribute('data-icon-stub', '1');
      opts.target.appendChild(this.el);
    }
  }

  $destroy(): void {
    this.el?.remove();
    this.el = null;
  }
}
