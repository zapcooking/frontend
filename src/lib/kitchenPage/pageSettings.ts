/**
 * Reading and saving a cook's own page settings, in the browser. The record is described in
 * docs/kitchen-page-contract.md.
 *
 * Two of the three relays the website reads must answer before anything can be changed, and
 * two must accept a save before it counts. Any two of three share one, so a save from another
 * device is always seen here.
 */
import { standardRelays } from '$lib/consts';
import { isPublicRelayUrl } from '$lib/live/endedEvent';
import { collect, type NostrEvent } from '$lib/relayCollect';
import { deletedBy, genuine, newerFirst, newestVersions } from './genuine';
import {
  ENOUGH_RELAYS,
  PAGE_SETTINGS_D,
  PAGE_SETTINGS_KIND,
  readPageSettings,
  tagValue,
  type PageSettings
} from './kitchenPage';

/** The newest version of the format this code can save. */
const SCHEMA_VERSION = 1;
/** Where every record goes, besides the cook's own relays. The website reads these. */
export const PAGE_RELAYS = [
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://relay.nostr.net'
] as const;
const READ_TIMEOUT_MS = 6000;
const SEND_TIMEOUT_MS = 10_000;
const MAX_OWN_RELAYS = 10;
/**
 * Many relays take events up to 64 KB. A signer app gets this encrypted, and sends it back
 * signed, which makes it about half as big again.
 */
export const MAX_CONTENT_BYTES = 36_000;

const EMPTY: PageSettings = { on: false, featured: [], collections: [], links: [], more: [] };

export interface CurrentSettings {
  settings: PageSettings;
  /** The newest record there is, even a deleted one. A save must be dated after it. */
  record: NostrEvent | null;
  deleted: boolean;
}

export type LoadedSettings =
  | ({ state: 'ready' } & CurrentSettings)
  /** Too few relays answered. */
  | { state: 'unknown' }
  /** There is a record, but this version of the site can't change it safely. */
  | { state: 'locked' };

export type SaveResult =
  | { state: 'saved'; current: CurrentSettings }
  /** Someone saved since `base` was loaded. Nothing was signed or sent. */
  | { state: 'changed'; current: CurrentSettings }
  /** The current settings couldn't be checked. Nothing was signed or sent. */
  | { state: 'unknown' }
  | { state: 'locked' }
  /** More than relays and signer apps are sure to take. Nothing was signed or sent. */
  | { state: 'too-big' }
  /** Not signed, so nothing was sent. */
  | { state: 'unsigned' }
  /**
   * Too few relays accepted it. Give `signed` back to send the same one again, along with
   * `base`, the settings it was made from: turning a page off can start from newer ones than
   * it was given.
   */
  | { state: 'refused'; signed: NostrEvent; base: CurrentSettings }
  /** The account changed on the way. Nothing was sent. */
  | { state: 'stopped' };

const bare = (url: string) => url.trim().toLowerCase().replace(/\/+$/, '');

/** The cook's own public relays that aren't already in `known`. Never Pantry. */
function ownRelays(own: string[], known: readonly string[]): string[] {
  const seen = new Set(known.map(bare));
  return own
    .filter((url) => {
      const key = bare(url);
      if (seen.has(key) || !isPublicRelayUrl(url)) return false;
      seen.add(key);
      return new URL(url).hostname !== 'pantry.zap.cooking';
    })
    .slice(0, MAX_OWN_RELAYS);
}

/** Fields of the saved record this version doesn't know, to keep when saving. */
function body(record: NostrEvent | null): Record<string, unknown> {
  try {
    const parsed = JSON.parse(record?.content ?? '');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function loadPageSettings(pubkey: string, own: string[]): Promise<LoadedSettings> {
  const urls = [...standardRelays, ...ownRelays(own, standardRelays)];
  const answers = await Promise.all(
    urls.map(async (url) => {
      const r = await collect(
        url,
        {
          settings: {
            kinds: [PAGE_SETTINGS_KIND],
            authors: [pubkey],
            '#d': [PAGE_SETTINGS_D],
            limit: 5
          },
          deletions: { kinds: [5], authors: [pubkey], limit: 500 }
        },
        { timeoutMs: READ_TIMEOUT_MS }
      );
      const answered = ['settings', 'deletions'].every((k) => r.done[k] && !(k in r.closed));
      return { url, events: r.events, answered };
    })
  );
  const counted = answers.filter(
    (a) => a.answered && (PAGE_RELAYS as readonly string[]).includes(a.url)
  );
  if (counted.length < ENOUGH_RELAYS) return { state: 'unknown' };

  const record =
    newestVersions(
      answers.flatMap((a) => a.events.settings),
      PAGE_SETTINGS_KIND,
      pubkey
    ).find((e) => tagValue(e, 'd') === PAGE_SETTINGS_D) ?? null;
  // An empty record is how some apps clear one: there's nothing in it to lose.
  if (!record || !record.content.trim())
    return { state: 'ready', settings: EMPTY, record, deleted: false };
  if (
    deletedBy(
      answers.flatMap((a) => a.events.deletions),
      pubkey
    )(record)
  )
    return { state: 'ready', settings: EMPTY, record, deleted: true };
  const settings = readPageSettings(record);
  if (!settings || Number(body(record).schemaVersion) > SCHEMA_VERSION) return { state: 'locked' };
  return { state: 'ready', settings, record, deleted: false };
}

export type Unsigned = Pick<NostrEvent, 'kind' | 'created_at' | 'tags' | 'content'>;

/** The record to sign, dated after `last`. It keeps fields of `base` that it doesn't know. */
function settingsRecord(
  choices: PageSettings,
  base: CurrentSettings,
  last: NostrEvent | undefined
): Unsigned {
  return {
    kind: PAGE_SETTINGS_KIND,
    created_at: Math.max(Math.floor(Date.now() / 1000), (last?.created_at ?? 0) + 1),
    tags: [
      ['d', PAGE_SETTINGS_D],
      ['client', 'Zap Cooking']
    ],
    content: JSON.stringify({
      ...(base.deleted ? {} : body(base.record)),
      schemaVersion: SCHEMA_VERSION,
      page: choices.on ? 'on' : 'off',
      featured: choices.featured,
      collections: choices.collections,
      // Left out when empty, also when the saved record had some.
      links: choices.links.length ? choices.links : undefined,
      more: choices.more.length ? choices.more : undefined
    })
  };
}

/** One relay's answer. Already having it counts as accepting it. */
function send(url: string, event: NostrEvent): Promise<boolean> {
  return new Promise((resolve) => {
    let ws: WebSocket | undefined;
    const finish = (accepted: boolean) => {
      clearTimeout(timer);
      resolve(accepted);
      try {
        ws?.close();
      } catch {
        // Already closed.
      }
    };
    const timer = setTimeout(() => finish(false), SEND_TIMEOUT_MS);
    try {
      ws = new WebSocket(url);
    } catch {
      return finish(false);
    }
    ws.onopen = () => ws?.send(JSON.stringify(['EVENT', event]));
    ws.onmessage = ({ data }) => {
      try {
        const [type, id, accepted, why] = JSON.parse(String(data));
        if (type === 'OK' && id === event.id)
          finish(accepted === true || String(why).startsWith('duplicate'));
      } catch {
        // Not an answer.
      }
    };
    ws.onerror = ws.onclose = () => finish(false);
  });
}

/** True as soon as enough of the relays the website reads have it. The rest carry on. */
function sendToAll(event: NostrEvent, own: string[]): Promise<boolean> {
  for (const url of ownRelays(own, PAGE_RELAYS)) void send(url, event);
  return new Promise((resolve) => {
    let accepted = 0;
    let waiting = PAGE_RELAYS.length;
    for (const url of PAGE_RELAYS)
      void send(url, event).then((ok) => {
        if (ok && ++accepted === ENOUGH_RELAYS) resolve(true);
        if (--waiting === 0) resolve(false);
      });
  });
}

/** A signer can change what it's given. Only exactly what was asked for is ever sent. */
function isWhatWasAsked(signed: NostrEvent, asked: Unsigned, pubkey: string): boolean {
  return (
    signed.pubkey === pubkey &&
    signed.kind === asked.kind &&
    signed.created_at === asked.created_at &&
    signed.content === asked.content &&
    JSON.stringify(signed.tags) === JSON.stringify(asked.tags) &&
    genuine(signed)
  );
}

/** These choices only turn the page off. Nobody needs a membership for that. */
export const onlyTurnsOff = (choices: PageSettings, saved: PageSettings): boolean =>
  !choices.on &&
  choices.featured.join() === saved.featured.join() &&
  choices.collections.join() === saved.collections.join() &&
  JSON.stringify([choices.links, choices.more]) === JSON.stringify([saved.links, saved.more]);

interface SaveOptions {
  pubkey: string;
  own: string[];
  choices: PageSettings;
  /** What the choices were made from. */
  base: CurrentSettings;
  /** From an earlier try that too few relays accepted. */
  signed?: NostrEvent | null;
  sign: (event: Unsigned) => Promise<NostrEvent | null>;
  /** Whether the same account is still signed in. */
  stillHere: () => boolean;
}

export async function savePageSettings(options: SaveOptions): Promise<SaveResult> {
  const { pubkey, own, choices, base, sign, stillHere } = options;
  const now = await loadPageSettings(pubkey, own);
  if (!stillHere()) return { state: 'stopped' };
  if (now.state !== 'ready') return now;

  // A relay can have our own earlier try. That isn't someone else's change.
  const earlier = options.signed ?? null;
  const known = [base.record, earlier].filter((e): e is NostrEvent => !!e).sort(newerFirst)[0];
  const isNewer = !!now.record && (!known || newerFirst(now.record, known) < 0);
  if (isNewer || (now.deleted && !base.deleted)) return { state: 'changed', current: now };

  const asked = settingsRecord(choices, base, known);
  // Turning a page off must always work, whatever another app put in the record.
  if (
    new TextEncoder().encode(asked.content).length > MAX_CONTENT_BYTES &&
    !onlyTurnsOff(choices, base.settings)
  )
    return { state: 'too-big' };
  let signed = earlier?.content === asked.content ? earlier : null;
  if (!signed) {
    signed = await sign(asked);
    if (!stillHere()) return { state: 'stopped' };
    if (!signed || !isWhatWasAsked(signed, asked, pubkey)) return { state: 'unsigned' };
  }
  if (!(await sendToAll(signed, own))) return { state: 'refused', signed, base };
  return { state: 'saved', current: { settings: choices, record: signed, deleted: false } };
}

/**
 * Turn the page off and keep everything else as it was saved. If another device saved since,
 * its choices are the ones kept: whoever turns a page off wants it off either way.
 */
export async function turnPageOff(options: Omit<SaveOptions, 'choices'>): Promise<SaveResult> {
  const off = (base: CurrentSettings) =>
    savePageSettings({ ...options, base, choices: { ...base.settings, on: false } });
  const result = await off(options.base);
  if (result.state !== 'changed') return result;
  if (!result.current.settings.on) return { state: 'saved', current: result.current };
  return off(result.current);
}
