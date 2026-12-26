/**
 * @mentions in a plain text box (the Reads body, which is Markdown): type @ and a
 * name, pick someone, and it is written as `nostr:npub1…` (NIP-27).
 */
import { searchProfiles, type SearchProfile } from '$lib/profileSearchService';

const QUERY_RE = /(?:^|[\s([])@([^\s@]{1,30})$/;

/** The name being typed after an @ at the caret, and where its @ is. */
export function mentionQueryAt(text: string, caret: number): { query: string; at: number } | null {
  const found = text.slice(Math.max(0, caret - 40), caret).match(QUERY_RE);
  return found ? { query: found[1], at: caret - found[1].length - 1 } : null;
}

/** Where a character is inside the box, from a copy of it laid out the same way. */
function caretPoint(area: HTMLTextAreaElement, at: number): { top: number; left: number } {
  const style = getComputedStyle(area);
  const copy = document.createElement('div');
  for (const prop of [
    'boxSizing', 'width', 'font', 'letterSpacing', 'lineHeight', 'padding', 'border', 'tabSize'
  ] as const) {
    copy.style[prop] = style[prop];
  }
  copy.style.cssText += ';position:absolute;visibility:hidden;white-space:pre-wrap;overflow-wrap:break-word;top:0;left:0';
  copy.textContent = area.value.slice(0, at);
  const mark = document.createElement('span');
  mark.textContent = '@';
  copy.append(mark);
  area.after(copy);
  const point = {
    top: area.offsetTop + mark.offsetTop + mark.offsetHeight - area.scrollTop,
    left: area.offsetLeft + mark.offsetLeft
  };
  copy.remove();
  return point;
}

let nextId = 0;

/** `wrap` holds the box and its list, and must be positioned. */
export function attachTextareaMentions(
  area: HTMLTextAreaElement,
  wrap: HTMLElement,
  onInsert: () => void
): void {
  const id = `mono-mentions-${++nextId}`;
  const list = document.createElement('ul');
  list.className = 'mono-mentions';
  list.id = id;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'People to mention');
  list.hidden = true;
  wrap.append(list);
  area.setAttribute('aria-autocomplete', 'list');
  area.setAttribute('aria-controls', id);

  let people: SearchProfile[] = [];
  let active = 0;
  let search = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const close = () => {
    clearTimeout(timer);
    search++;
    people = [];
    list.hidden = true;
    area.removeAttribute('aria-activedescendant');
  };

  const pick = (person: SearchProfile) => {
    const typed = mentionQueryAt(area.value, area.selectionStart);
    close();
    if (!typed) return;
    const text = `nostr:${person.npub} `;
    const end = area.selectionEnd + (area.value[area.selectionEnd] === ' ' ? 1 : 0);
    area.focus();
    area.setSelectionRange(typed.at, end);
    // Typed, as far as the browser knows, so Undo takes it back.
    if (!document.execCommand?.('insertText', false, text)) {
      area.setRangeText(text, typed.at, end, 'end');
    }
    onInsert();
  };

  const paint = (at: number) => {
    list.replaceChildren(
      ...people.map((person, i) => {
        const item = document.createElement('li');
        item.id = `${id}-${i}`;
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(i === active));
        if (person.picture) {
          const img = document.createElement('img');
          img.alt = '';
          img.referrerPolicy = 'no-referrer';
          img.src = person.picture;
          img.onerror = () => img.remove();
          item.append(img);
        }
        const name = document.createElement('span');
        name.textContent = person.displayName || person.name || `${person.npub.slice(0, 12)}…`;
        item.append(name);
        if (person.nip05) {
          const nip05 = document.createElement('small');
          nip05.textContent = person.nip05;
          item.append(nip05);
        }
        // Before the box loses focus, so the caret is still where the name is.
        item.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          pick(person);
        });
        return item;
      })
    );
    list.hidden = !people.length;
    if (!people.length) return area.removeAttribute('aria-activedescendant');
    area.setAttribute('aria-activedescendant', `${id}-${active}`);
    const point = caretPoint(area, at);
    list.style.top = `${point.top + 4}px`;
    list.style.left = `${Math.max(0, Math.min(point.left, wrap.clientWidth - list.offsetWidth))}px`;
  };

  const look = () => {
    const typed = area.selectionStart === area.selectionEnd ? mentionQueryAt(area.value, area.selectionStart) : null;
    close();
    if (!typed) return;
    const mine = search;
    const show = (found: SearchProfile[]) => {
      if (mine !== search || !area.isConnected) return;
      people = found.slice(0, 6);
      active = Math.min(active, Math.max(0, people.length - 1));
      paint(typed.at);
    };
    active = 0;
    timer = setTimeout(() => {
      searchProfiles(typed.query, 6, { onPartial: show }).then(show, () => {});
    }, 150);
  };

  area.addEventListener('input', look);
  area.addEventListener('click', look);
  area.addEventListener('blur', close);
  area.addEventListener('scroll', close);
  area.addEventListener('keydown', (e) => {
    // 229: Safari's Enter that ends a composition no longer says it is composing.
    if (list.hidden || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      active = (active + (e.key === 'ArrowDown' ? 1 : people.length - 1)) % people.length;
      const typed = mentionQueryAt(area.value, area.selectionStart);
      if (typed) paint(typed.at);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      pick(people[active]);
    } else if (e.key === 'Escape') {
      close();
    } else {
      return;
    }
    e.preventDefault();
  });
}
