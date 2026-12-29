/** The rules around adding someone to Fresh. Made-up accounts and a made-up relay only. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';

vi.mock('$lib/relayCollect', () => ({ unionKeyed: vi.fn() }));
import { unionKeyed } from '$lib/relayCollect';
import {
  FRESH_ADMIN_URL,
  FRESH_PEOPLE_URL,
  FreshRelayError,
  addRecord,
  addToFresh,
  askBlocked,
  askInFresh,
  askPicked,
  askProfiles,
  askTier,
  readPerson,
  readSources
} from './freshAdmin';

const COOK = 'c'.repeat(64);
const ADMIN = 'a'.repeat(64);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

type Answer = () => Response | Promise<Response>;
let answers: Record<string, Answer>;
const sent: { method: string; params: string[] }[] = [];
const sign = vi.fn(async (_: { method: string; url: string; bodyString: string }) => 'Nostr x');

beforeEach(() => {
  sent.length = 0;
  sign.mockReset().mockResolvedValue('Nostr x');
  answers = {
    trust: () => json({ trusted: [] }),
    listallowedpubkeys: () => json({ result: [] }),
    listbannedpubkeys: () => json({ result: [] }),
    allowpubkey: () => json({ result: true })
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      if (url.endsWith('/trust')) return answers.trust();
      if (url.endsWith('/admin/people')) return answers.people();
      sent.push(body);
      return answers[body.method]();
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

const adds = () => sent.filter((s) => s.method === 'allowpubkey');

describe('readPerson', () => {
  const good: [string, string][] = [
    ['npub', nip19.npubEncode(COOK)],
    ['nostr: npub', `nostr:${nip19.npubEncode(COOK)}`],
    ['nprofile', nip19.nprofileEncode({ pubkey: COOK, relays: ['wss://r.example'] })],
    ['profile link', `https://zap.cooking/user/${nip19.npubEncode(COOK)}?tab=recipes`],
    ['hex key', ` ${COOK.toUpperCase()} `]
  ];
  for (const [what, text] of good) {
    it(`reads a ${what}`, () => expect(readPerson(text)).toEqual({ pubkey: COOK }));
  }

  it('refuses posts and anything else', () => {
    expect(readPerson(nip19.noteEncode(COOK))).toEqual({ problem: 'post' });
    const naddr = nip19.naddrEncode({ kind: 30023, pubkey: COOK, identifier: 'pie' });
    expect(readPerson(naddr)).toEqual({ problem: 'post' });
    expect(readPerson('pie')).toEqual({ problem: 'unknown' });
    expect(readPerson(nip19.npubEncode(COOK).slice(0, -1))).toEqual({ problem: 'unknown' });
  });
});

describe('what is saved with an add', () => {
  it('comes back as it was saved', () => {
    for (const wasIn of [true, false]) {
      const reason = `seed:cooks (seed file); nip86:${ADMIN} (${addRecord(wasIn, 'Bakes; (a lot)')})`;
      expect(readSources(reason)).toEqual([
        { from: 'built-in', note: '' },
        { from: 'button', by: ADMIN, note: 'Bakes (a lot)', wasIn }
      ]);
    }
  });

  it('reads the other sources, and adds made elsewhere', () => {
    expect(readSources(`nip51:${ADMIN} (nip51 0123456789ab); nip86:${ADMIN}`)).toEqual([
      { from: 'signed-list', by: ADMIN, note: '' },
      { from: 'button', by: ADMIN, note: '' }
    ]);
    expect(readSources('something new')).toEqual([{ from: 'other', note: 'something new' }]);
  });
});

describe('asking the relay', () => {
  it('signs the exact request it sends', async () => {
    await askPicked(sign);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe(FRESH_ADMIN_URL);
    expect(sign).toHaveBeenCalledWith({ method: 'POST', url, bodyString: init!.body });
    expect((init!.headers as Record<string, string>)['Content-Type']).toBe(
      'application/nostr+json+rpc'
    );
    expect(init!.cache).toBe('no-store');
  });

  const bad: [string, Answer][] = [
    [
      'is down, or its refusal can’t be read',
      () => Promise.reject(new TypeError('Failed to fetch'))
    ],
    ['refuses', () => json({ error: 'restricted: admin keys only' }, 401)],
    ['refuses with a 200', () => json({ error: 'restricted: admin keys only' })],
    ['answers with an error page', () => new Response('<html>', { status: 502 })],
    ['answers with nothing', () => json({})],
    ['answers with something else', () => json({ result: 'ok' })],
    ['gives a row we can’t read', () => json({ result: [{ pubkey: 'x' }] })]
  ];
  for (const [what, answer] of bad) {
    it(`has no list when the relay ${what}`, async () => {
      answers.listbannedpubkeys = answer;
      await expect(askBlocked(sign)).rejects.toBeInstanceOf(FreshRelayError);
    });
  }

  it('doesn’t take a busy or broken answer for "not in Fresh"', async () => {
    for (const answer of [
      () => json({ error: 'rate limited' }, 429),
      () => json({ error: 'trust set not loaded yet' }, 503),
      () => json({}),
      () => Promise.reject(new TypeError('Failed to fetch'))
    ]) {
      answers.trust = answer;
      await expect(askInFresh(COOK)).rejects.toBeInstanceOf(FreshRelayError);
    }
  });
});

describe('askTier', () => {
  const totals = { t1: 1, t2: 0, t3: 0, blocked: 0 };
  const person = { pubkey: COOK, list: 't1', reasons: [{ type: 'member' }] };

  it('signs the exact request, for the address it goes to', async () => {
    answers.people = () => json({ totals, found: 1, people: [person] });
    expect(await askTier(sign, 't1')).toEqual({ totals, found: 1, people: [person] });
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe(FRESH_PEOPLE_URL);
    expect(sign).toHaveBeenCalledWith({ method: 'POST', url, bodyString: init!.body });
    expect(init!.cache).toBe('no-store');
  });

  it('takes nothing but a whole answer', async () => {
    const bad: unknown[] = [
      null,
      { error: 'admin keys only' },
      { found: 1, people: [person] },
      { totals: { ...totals, t2: undefined }, found: 1, people: [person] },
      { totals, people: [person] },
      { totals, found: 1 },
      { totals, found: 1, people: [{ ...person, pubkey: 'x' }] },
      { totals, found: 1, people: [{ ...person, list: 't2' }] },
      { totals, found: 1, people: [{ ...person, name: {} }] },
      { totals, found: 1, people: [{ ...person, reasons: undefined }] },
      { totals, found: 1, people: [{ ...person, reasons: [{ type: 'followed', by: [{}] }] }] }
    ];
    for (const body of bad) {
      answers.people = () => json(body);
      await expect(askTier(sign, 't1'), JSON.stringify(body)).rejects.toBeInstanceOf(
        FreshRelayError
      );
    }
    answers.people = () => json({ totals, found: 1, people: [person] }, 401);
    await expect(askTier(sign, 't1')).rejects.toBeInstanceOf(FreshRelayError);
  });
});

describe('addToFresh', () => {
  it('saves whether they were in Fresh already', async () => {
    expect(await addToFresh(sign, COOK, 'Great bread')).toEqual({ outcome: 'added', wasIn: false });
    answers.trust = () => json({ trusted: [COOK] });
    expect(await addToFresh(sign, COOK, 'Great bread')).toEqual({ outcome: 'added', wasIn: true });
    expect(adds().map((a) => a.params)).toEqual([
      [COOK, '[already in Fresh: no] Great bread'],
      [COOK, '[already in Fresh: yes] Great bread']
    ]);
  });

  it('sends nothing for someone who was blocked a moment ago', async () => {
    answers.listbannedpubkeys = () => json({ result: [{ pubkey: COOK, reason: 'seed:x' }] });
    expect((await addToFresh(sign, COOK, 'n')).outcome).toBe('blocked');
    expect(adds()).toEqual([]);
  });

  it('sends nothing when it can’t check first', async () => {
    for (const key of ['trust', 'listbannedpubkeys']) {
      const before = answers[key];
      answers[key] = () => json({ error: 'no' }, 401);
      expect(await addToFresh(sign, COOK, 'n')).toEqual({ outcome: 'not-sent' });
      answers[key] = before;
    }
    expect(adds()).toEqual([]);
  });

  it('never says added without a yes', async () => {
    for (const answer of [
      () => json({ error: 'restricted: admin keys only' }, 401),
      () => json({ error: 'restricted: admin keys only' }),
      () => json({ result: true, error: 'could not save' }),
      () => json({ result: false }),
      () => json({ result: 'true' }),
      () => json({}),
      () => new Response('', { status: 200 }),
      () => Promise.reject(new TypeError('Failed to fetch'))
    ]) {
      answers.allowpubkey = answer;
      expect(await addToFresh(sign, COOK, 'n')).toEqual({ outcome: 'unclear' });
    }
  });
});

it('takes the newest signed profile of the people asked for', async () => {
  const key = generateSecretKey();
  const pubkey = getPublicKey(key);
  const profile = (created_at: number, content: object, by = key) =>
    finalizeEvent({ kind: 0, created_at, tags: [], content: JSON.stringify(content) }, by);
  const forged = { ...profile(9, { name: 'Forged' }), content: '{"name":"Someone else"}' };
  vi.mocked(unionKeyed).mockResolvedValue({
    events: {
      p0: [
        profile(1, { name: 'Old' }),
        profile(2, { display_name: ' Tina ', picture: 'javascript:alert(1)' }),
        JSON.parse(JSON.stringify(forged)),
        profile(3, { name: 'Not asked for' }, generateSecretKey())
      ]
    },
    anyDone: { p0: true }
  } as never);
  expect(await askProfiles([pubkey])).toEqual(new Map([[pubkey, { name: 'Tina', picture: null }]]));
});
