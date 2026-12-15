/**
 * Makes images inside rendered markdown (article and recipe bodies, which
 * arrive as `{@html}` strings) open the lightbox like images in posts.
 *
 * The body HTML is a string, so the images can't carry Svelte handlers.
 * This action delegates clicks and Enter/Space from the container instead,
 * and marks each image as a button so it's reachable from the keyboard. A
 * MutationObserver re-marks images when the HTML changes (translation,
 * mention names resolving).
 *
 * Images inside links are left alone: the author linked them somewhere.
 */

const MARK = 'lightbox';

function isLightboxImage(el: Element): el is HTMLImageElement {
  return el.tagName === 'IMG' && !el.closest('a');
}

function srcOf(img: HTMLImageElement): string {
  return img.getAttribute('src') || img.src;
}

/** Mark every eligible image under `root`. Returns how many were newly marked. */
export function markProseImages(root: ParentNode): number {
  let marked = 0;
  root.querySelectorAll('img').forEach((img) => {
    if (img.dataset[MARK] || !isLightboxImage(img) || !srcOf(img)) return;
    img.dataset[MARK] = '1';
    img.setAttribute('role', 'button');
    img.tabIndex = 0;
    if (!img.getAttribute('alt')) img.setAttribute('aria-label', 'View image');
    img.style.cursor = 'zoom-in';
    marked++;
  });
  return marked;
}

/** Sources of the marked images under `root`, in document order. */
export function proseImageUrls(root: ParentNode): string[] {
  return Array.from(root.querySelectorAll<HTMLImageElement>(`img[data-${MARK}]`)).map(srcOf);
}

/** The marked image an event came from, if any. */
function imageFrom(e: Event): HTMLImageElement | null {
  const target = e.target as Element | null;
  const img = target?.closest?.(`img[data-${MARK}]`);
  return (img as HTMLImageElement | null) ?? null;
}

export function proseImageLightbox(node: HTMLElement, onOpen: (src: string) => void) {
  let open = onOpen;

  const onClick = (e: MouseEvent) => {
    const img = imageFrom(e);
    if (!img) return;
    e.preventDefault();
    open(srcOf(img));
  };
  const onKeydown = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const img = imageFrom(e);
    if (!img) return;
    e.preventDefault();
    open(srcOf(img));
  };

  markProseImages(node);
  const observer =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => markProseImages(node))
      : null;
  observer?.observe(node, { childList: true, subtree: true });
  node.addEventListener('click', onClick);
  node.addEventListener('keydown', onKeydown);

  return {
    update(next: (src: string) => void) {
      open = next;
    },
    destroy() {
      observer?.disconnect();
      node.removeEventListener('click', onClick);
      node.removeEventListener('keydown', onKeydown);
    }
  };
}
