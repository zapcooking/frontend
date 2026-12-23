import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  finalizeEvent,
  generateSecretKey,
  type EventTemplate,
  type VerifiedEvent
} from 'nostr-tools';
import { normalizeUrl } from '$lib/nip98';

// The real ADMIN_PUBKEYS are public keys we can't sign for. Swap in a
// test-generated admin key so the positive-control case can produce a
// signature the gate accepts; the non-admin cases then fail ONLY on the
// pubkey check, which is exactly the behavior under test.
const admin = vi.hoisted(() => ({
  sk: null as unknown as Uint8Array,
  pk: ''
}));

vi.mock('$lib/adminAuth', async () => {
  const { generateSecretKey, getPublicKey } = await import('nostr-tools');
  const sk = generateSecretKey();
  admin.sk = sk;
  admin.pk = getPublicKey(sk);
  return { ADMIN_PUBKEYS: [admin.pk] };
});

import { GET } from './+server';

const ENDPOINT = 'https://zap.cooking/api/admin/nourish-flags';

function authHeader(event: VerifiedEvent): string {
  return `Nostr ${btoa(JSON.stringify(event))}`;
}

async function signAuth(opts: {
  url?: string;
  method?: string;
  secretKey?: Uint8Array;
}): Promise<VerifiedEvent> {
  const template: EventTemplate = {
    kind: 27235,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['u', normalizeUrl(opts.url ?? ENDPOINT)],
      ['method', (opts.method ?? 'GET').toUpperCase()]
    ],
    content: ''
  };
  return finalizeEvent(template, opts.secretKey ?? admin.sk);
}

async function invokeGet(opts: { authorization?: string; url?: string }) {
  const headers = new Headers();
  if (opts.authorization) headers.set('Authorization', opts.authorization);
  const request = new Request(opts.url ?? ENDPOINT, { method: 'GET', headers });
  return GET({ request, platform: undefined } as Parameters<typeof GET>[0]);
}

describe('GET /api/admin/nourish-flags — NIP-98 admin gate', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('missing Authorization header → 403', async () => {
    const response = await invokeGet({});

    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe('forbidden');
  });

  it('malformed Authorization header → 403', async () => {
    const response = await invokeGet({ authorization: 'Nostr !!!not-base64!!!' });

    expect(response.status).toBe(403);
  });

  it('valid NIP-98 signature from a non-admin key → 403 (pubkey gate)', async () => {
    // Fully well-formed auth event: right kind, URL, method, fresh
    // timestamp, valid signature. The ONLY failure is that the signing
    // pubkey is not in ADMIN_PUBKEYS — this pins the gate that replaced
    // the spoofable x-admin-pubkey header (audit R6).
    const nonAdminSk = generateSecretKey();
    const event = await signAuth({ secretKey: nonAdminSk });
    const response = await invokeGet({ authorization: authHeader(event) });

    expect(response.status).toBe(403);
    expect(warnSpy).toHaveBeenCalledWith('[admin.nourish-flags.auth-failed]', {
      reason: 'pubkey-mismatch'
    });
  });

  it('valid signature from an admin key passes the gate (reaches the KV check)', async () => {
    // platform is undefined, so after auth the handler hits
    // kv_unavailable → 503. That status proves auth passed; a broken
    // gate would have returned 403 instead.
    const event = await signAuth({});
    const response = await invokeGet({ authorization: authHeader(event) });

    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe('kv_unavailable');
  });
});
