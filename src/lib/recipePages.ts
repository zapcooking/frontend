import {
  NDKRelaySet,
  NDKSubscriptionCacheUsage,
  normalizeRelayUrl,
  type NDKEvent,
  type NDKFilter,
  type NDKRelay
} from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';

/**
 * How /recipes asks for every page, the first one included: relays only.
 *
 * NDK also keeps the recipes it has seen in this browser, and by default mixes
 * one or more of those into the answer, however old. That moved the list's place
 * too far back. (/recipes keeps its own saved first page.)
 *
 * `groupable: false` sends the request at once. NDK otherwise holds it for up
 * to 100 ms to combine it with similar ones, and there are none to wait for.
 */
export const RECIPE_PAGE_OPTIONS = {
  closeOnEose: true,
  cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY,
  groupable: false
};

/** Some relays never say they have finished. Don't wait for them forever. */
export const RECIPE_PAGE_TIMEOUT_MS = 8000;

/** How long to leave a relay that didn't answer or refused. Doubles each time. */
export const RELAY_REST_MS = 60_000;

/** 'end': no relay has anything older. 'silent': the ones left aren't answering. */
export type PageResult = 'more' | 'end' | 'silent';

interface RelayPlace {
  url: string;
  /** The oldest recipe it has sent. Its next page starts here, with this second included. */
  until?: number;
  /** When each recipe it has sent was made. */
  times: number[];
  /** It has nothing older. */
  done: boolean;
  /** Didn't answer: leave it alone until then. */
  restUntil: number;
  rests: number;
}

/**
 * What to put on screen: the recipes from `readyFrom` on, and every card that
 * is there already. While the first page comes in, a relay with few recipes can
 * put old ones on screen before slower relays have got that far. Those stay, and
 * the recipes between them follow. So this list can have gaps before `readyFrom`.
 */
export function recipesToShow(
  fetched: NDKEvent[],
  onScreen: NDKEvent[],
  readyFrom: number
): NDKEvent[] {
  const shown = new Set(onScreen);
  return fetched.filter((e) => shown.has(e) || (e.created_at || 0) >= readyFrom);
}

/**
 * Walks back through the recipes of several relays, newest first.
 *
 * Relays hold different recipes, so 100 from one can reach back a month and 100
 * from another two years. Each one is asked separately and keeps its own place.
 * `readyFrom` is as far back as they have all got: anything older has to wait,
 * because a relay may still send something newer than it.
 */
export class RecipePager {
  /** Recipes from this second on can be shown. */
  readyFrom = -Infinity;

  private relays: RelayPlace[];
  private seen = new Set<string>();
  private started: boolean;
  private stops = new Set<() => void>();

  /** `from` continues a list whose recipes are complete back to that second. */
  constructor(
    private ndk: NDK,
    private filter: NDKFilter,
    from?: number
  ) {
    // The same address can be there twice, with and without the slash.
    const urls = new Set((ndk.explicitRelayUrls ?? []).map((url) => normalizeRelayUrl(url)));
    this.relays = [...urls].map((url) => ({
      url,
      until: from,
      times: [],
      done: false,
      restUntil: 0,
      rests: 0
    }));
    this.started = from !== undefined;
    if (from !== undefined) this.readyFrom = from;
  }

  /** Ask for the next page. `onEvent` gets each recipe once, whichever relays have it. */
  async next(limit: number, onEvent: (event: NDKEvent) => void): Promise<PageResult> {
    const left = this.relays.filter((r) => !r.done);
    const awake = left.filter((r) => r.restUntil <= Date.now());
    // Not the ones that already sent a page or more beyond what can be shown.
    const short = awake.filter((r) => r.times.filter((t) => t < this.readyFrom).length < limit);
    // With only resting relays left, there's nothing to gain by waiting longer.
    await Promise.all((short.length ? short : left).map((r) => this.ask(r, limit, onEvent)));
    this.started = true;
    if (this.relays.every((r) => r.done)) return 'end';
    return this.answering().length ? 'more' : 'silent';
  }

  stop() {
    for (const stop of [...this.stops]) stop();
  }

  private answering() {
    return this.relays.filter((r) => !r.done && !r.rests);
  }

  private async ask(relay: RelayPlace, limit: number, onEvent: (event: NDKEvent) => void) {
    const { until } = relay;
    const times: number[] = [];
    const answered = await this.fetch(relay.url, limit, until, (event, fromThisRelay) => {
      const time = event.created_at ?? 0;
      if (fromThisRelay) times.push(time);
      if (this.seen.has(event.id)) return;
      this.seen.add(event.id);
      onEvent(event);
    });

    const oldest = Math.min(...times);
    if (times.length && (until === undefined || oldest < until)) {
      relay.until = oldest;
      relay.times.push(...times);
    } else if (answered && until !== undefined && times.length >= limit) {
      // A whole page made in the same second: this is the only way past it.
      relay.until = until - 1;
    } else if (answered) {
      relay.done = true;
    }

    if (answered) relay.rests = 0;
    else relay.restUntil = Date.now() + RELAY_REST_MS * 2 ** relay.rests++;
    this.updateReadyFrom();
  }

  private updateReadyFrom() {
    const places = this.answering().flatMap((r) => (r.until === undefined ? [] : [r.until]));
    const newest = Math.max(...places);
    // While the first page comes in, a slower relay can still move this forward.
    // After that it only goes back.
    this.readyFrom = this.started ? Math.min(this.readyFrom, newest) : newest;
  }

  /** Resolves true when the relay said it had finished, false if it refused or time ran out. */
  private fetch(
    url: string,
    limit: number,
    until: number | undefined,
    onEvent: (event: NDKEvent, fromThisRelay: boolean) => void
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const filter = { ...this.filter, limit, ...(until === undefined ? {} : { until }) };
      const sub = this.ndk.subscribe(
        filter,
        RECIPE_PAGE_OPTIONS,
        // `false`: don't start a second connection to one that is still connecting.
        NDKRelaySet.fromRelayUrls([url], this.ndk, false)
      );
      // A relay that connects meanwhile can join NDK's request, so check who's talking.
      const isThis = (relay?: NDKRelay) => relay?.url === url;
      const finish = (answered: boolean) => {
        clearTimeout(timeout);
        this.stops.delete(stop);
        sub.stop();
        resolve(answered);
      };
      const stop = () => finish(false);
      this.stops.add(stop);
      const timeout = setTimeout(
        () => finish([...sub.eosesSeen].some(isThis)),
        RECIPE_PAGE_TIMEOUT_MS
      );
      const others = new Map<string, NDKEvent>();
      sub.on('event', (event: NDKEvent, relay?: NDKRelay) => {
        if (!isThis(relay)) others.set(event.id, event);
        onEvent(event, isThis(relay));
      });
      sub.on('event:dup', (id: string, relay?: NDKRelay) => {
        const event = others.get(id);
        if (event && isThis(relay)) onEvent(event, true);
      });
      sub.on('eose', () => finish(true));
      sub.on('closed', (relay: NDKRelay) => {
        if (isThis(relay)) finish(false);
      });
    });
  }
}
