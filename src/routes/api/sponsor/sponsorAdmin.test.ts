import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  finalizeEvent,
  generateSecretKey,
  type EventTemplate,
  type VerifiedEvent
} from 'nostr-tools';
import { normalizeUrl, sha256Hex } from '$lib/nip98';

const admin = vi.hoisted(() => ({
  sk: null as unknown as Uint8Array,
  pk: ''
}));

const sponsorStore = vi.hoisted(() => ({
  getSponsor: vi.fn(),
  hideSponsor: vi.fn(),
  unhideSponsor: vi.fn(),
  getActiveSponsors: vi.fn(),
  getAllSponsors: vi.fn()
}));

vi.mock('$lib/adminAuth', async () => {
  const { generateSecretKey, getPublicKey } = await import('nostr-tools');
  const sk = generateSecretKey();
  admin.sk = sk;
  admin.pk = getPublicKey(sk);
  return { ADMIN_PUBKEYS: [admin.pk] };
});

vi.mock('$lib/sponsorStore.server', () => sponsorStore);

import { POST as adminPost } from './admin/+server';
import { GET as activeGet } from './active/+server';

const ADMIN_ENDPOINT = 'https://zap.cooking/api/sponsor/admin';
const ACTIVE_ENDPOINT = 'https://zap.cooking/api/sponsor/active?admin=true';

function authHeader(event: VerifiedEvent): string {
  return `Nostr ${btoa(JSON.stringify(event))}`;
}

async function signAuth(opts: {
  url: string;
  method: string;
  bodyString?: string;
  secretKey?: Uint8Array;
}): Promise<VerifiedEvent> {
  const tags: string[][] = [
    ['u', normalizeUrl(opts.url)],
    ['method', opts.method.toUpperCase()]
  ];
  if (opts.bodyString !== undefined) {
    tags.push(['payload', await sha256Hex(new TextEncoder().encode(opts.bodyString))]);
  }
  const template: EventTemplate = {
    kind: 27235,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: ''
  };
  return finalizeEvent(template, opts.secretKey ?? admin.sk);
}

beforeEach(() => {
  sponsorStore.getSponsor.mockReset();
  sponsorStore.hideSponsor.mockReset();
  sponsorStore.unhideSponsor.mockReset();
  sponsorStore.getActiveSponsors.mockReset();
  sponsorStore.getAllSponsors.mockReset();
});

describe('POST /api/sponsor/admin — NIP-98 admin gate', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  const BODY = { action: 'hide', sponsorId: 'sp_1' };
  const bodyString = JSON.stringify(BODY);

  async function invokePost(authorization?: string) {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (authorization) headers.set('Authorization', authorization);
    const request = new Request(ADMIN_ENDPOINT, { method: 'POST', headers, body: bodyString });
    return adminPost({ request, platform: undefined } as Parameters<typeof adminPost>[0]);
  }

  it('missing Authorization header → 403, store untouched', async () => {
    const response = await invokePost();

    expect(response.status).toBe(403);
    expect(sponsorStore.hideSponsor).not.toHaveBeenCalled();
  });

  it('malformed Authorization header → 403', async () => {
    const response = await invokePost('Bearer something-else');

    expect(response.status).toBe(403);
  });

  it('valid signature from a non-admin key → 403 (pubkey gate), store untouched', async () => {
    // Correct kind/URL/method/payload binding — the only failure is the
    // pubkey gate. Pins the fix that replaced the spoofable
    // body-supplied adminPubkey (audit R6).
    const nonAdminSk = generateSecretKey();
    const event = await signAuth({
      url: ADMIN_ENDPOINT,
      method: 'POST',
      bodyString,
      secretKey: nonAdminSk
    });
    const response = await invokePost(authHeader(event));

    expect(response.status).toBe(403);
    expect(sponsorStore.getSponsor).not.toHaveBeenCalled();
    expect(sponsorStore.hideSponsor).not.toHaveBeenCalled();
  });

  it('valid signature from an admin key → 200 and the hide runs', async () => {
    sponsorStore.getSponsor.mockResolvedValue({ id: 'sp_1', status: 'active' });
    sponsorStore.hideSponsor.mockResolvedValue({ id: 'sp_1', status: 'hidden' });

    const event = await signAuth({ url: ADMIN_ENDPOINT, method: 'POST', bodyString });
    const response = await invokePost(authHeader(event));

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.success).toBe(true);
    expect(data.sponsor.status).toBe('hidden');
    expect(sponsorStore.hideSponsor).toHaveBeenCalledWith(null, 'sp_1');
  });
});

describe('GET /api/sponsor/active?admin=true — NIP-98 admin gate', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  async function invokeActiveGet(opts: { authorization?: string; url?: string }) {
    const headers = new Headers();
    if (opts.authorization) headers.set('Authorization', opts.authorization);
    const request = new Request(opts.url ?? ACTIVE_ENDPOINT, { method: 'GET', headers });
    return activeGet({
      request,
      url: new URL(opts.url ?? ACTIVE_ENDPOINT),
      platform: undefined
    } as Parameters<typeof activeGet>[0]);
  }

  it('missing Authorization header → 403', async () => {
    const response = await invokeActiveGet({});

    expect(response.status).toBe(403);
    expect(sponsorStore.getAllSponsors).not.toHaveBeenCalled();
  });

  it('valid signature from a non-admin key → 403 (pubkey gate)', async () => {
    const nonAdminSk = generateSecretKey();
    const event = await signAuth({ url: ACTIVE_ENDPOINT, method: 'GET', secretKey: nonAdminSk });
    const response = await invokeActiveGet({ authorization: authHeader(event) });

    expect(response.status).toBe(403);
    expect(sponsorStore.getAllSponsors).not.toHaveBeenCalled();
  });

  it('valid signature from an admin key → 200 with full sponsor details', async () => {
    sponsorStore.getAllSponsors.mockResolvedValue([]);

    const event = await signAuth({ url: ACTIVE_ENDPOINT, method: 'GET' });
    const response = await invokeActiveGet({ authorization: authHeader(event) });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sponsors: [] });
    expect(sponsorStore.getAllSponsors).toHaveBeenCalled();
  });

  it('public branch (no ?admin=true) stays open — the gate only guards admin mode', async () => {
    sponsorStore.getActiveSponsors.mockResolvedValue([]);

    const response = await invokeActiveGet({ url: 'https://zap.cooking/api/sponsor/active' });

    expect(response.status).toBe(200);
    expect(sponsorStore.getActiveSponsors).toHaveBeenCalled();
  });
});
