/**
 * A stand-in for Pantry's API that follows its rules (member-relay
 * `api/payments.ts`): a payment counts once by its id, time is added to the
 * later of now and the current end date, Founder seats are kept apart, and the
 * member list comes 100 at a time, newest first.
 */
const DAY = 86_400_000;

type Row = {
  pubkey: string;
  status: string;
  tier: string;
  subscription_end: string;
  payment_id: string | null;
  payment_method: string | null;
  created_at: string;
};

export type PaymentRow = {
  payment_id: string;
  pubkey: string;
  product: 'cook' | 'founder';
  subscription_months: number;
  subscription_id?: string;
  founder_id?: string;
  state: 'applied' | 'no_change' | 'held';
  reason: string | null;
  [key: string]: unknown;
};

const isSeat = (id: string | null | undefined) => /^(genesis_|founder)/i.test(id ?? '');
const seatOf = (row?: Row) =>
  !row || !isSeat(row.payment_id) ? 'none' : row.status === 'cancelled' ? 'cancelled' : 'current';

export class FakePantry {
  rows: Row[] = [];
  payments: PaymentRow[] = [];
  /** Held payments a person has marked handled, by id. */
  handled = new Set<string>();
  names = new Map<string, string>();
  /** Names claimed, in order: claiming again replaces the first. */
  claims: string[] = [];
  /** Answer the next payment with this. 'lost' saves it, then drops the answer. */
  failNext: 'error' | 'lost' | null = null;
  /** A Pantry from before payments were recorded. */
  old = false;
  down = false;
  /** Hold every list answer until this many have been asked for. */
  listTogether = 0;
  waiting: (() => void)[] = [];

  add(row: Partial<Row> & { pubkey: string }) {
    this.rows.push({
      status: 'active',
      tier: 'standard',
      subscription_end: new Date(Date.now() + 365 * DAY).toISOString(),
      payment_id: null,
      payment_method: 'stripe',
      created_at: new Date(Date.now() - this.rows.length * 1000).toISOString(),
      ...row
    });
  }

  find(pubkey: string) {
    return this.rows.find((r) => r.pubkey === pubkey);
  }

  private extended(from: string | null, months: number) {
    const start = from && new Date(from) > new Date() ? new Date(from) : new Date();
    start.setMonth(start.getMonth() + months);
    return start.toISOString();
  }

  private decide(row: Row | undefined, p: any): [PaymentRow['state'], string | null] {
    if (p.hold) return ['held', p.hold];
    const seat = seatOf(row);
    if (p.product === 'founder') {
      if (seat === 'current') {
        const second =
          Date.now() - new Date(p.paid_at).getTime() < 7 * DAY &&
          this.payments.some((x) => x.pubkey === row!.pubkey && x.state === 'applied');
        return [p.older && !second ? 'no_change' : 'held', 'already_founder'];
      }
      if (seat === 'cancelled' && p.older) return ['held', 'cancelled_founder'];
      return ['applied', null];
    }
    if (seat === 'cancelled') return ['held', 'cancelled_founder'];
    if (seat === 'current') return ['held', 'founder'];
    if (
      p.renewal &&
      this.payments.some(
        (x) => x.subscription_id === p.subscription_id && x.reason === 'second_subscription'
      )
    ) {
      return ['held', 'second_subscription'];
    }
    if (p.older && row) {
      const paid = new Date(p.paid_at);
      paid.setMonth(paid.getMonth() + p.subscription_months);
      if (new Date(row.subscription_end).getTime() > paid.getTime() - 4 * DAY) {
        return ['no_change', 'older_payment'];
      }
    }
    return ['applied', null];
  }

  fetch = async (input: string, init: RequestInit = {}) => {
    if (this.down) throw new TypeError('fetch failed');
    const url = new URL(input);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

    if (url.pathname === '/api/members' && !init.method) {
      const limit = Number(url.searchParams.get('limit') ?? 100);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const newestFirst = [...this.rows].sort((a, b) => b.created_at.localeCompare(a.created_at));
      const copy = JSON.stringify({
        members: newestFirst.slice(offset, offset + limit),
        total: newestFirst.length
      });
      if (this.listTogether > 0) {
        await new Promise<void>((resolve) => {
          this.waiting.push(resolve);
          if (this.waiting.length >= this.listTogether) {
            this.listTogether = 0;
            this.waiting.forEach((go) => go());
          }
        });
      }
      return new Response(copy, { status: 200 });
    }

    const pay = url.pathname.match(/^\/api\/members\/([^/]+)\/payments$/);
    if (pay && init.method === 'POST') {
      if (this.old) return new Response('Cannot POST', { status: 404 });
      const failure = this.failNext;
      this.failNext = null;
      if (failure === 'error') return reply({ error: 'Internal server error' }, 500);
      if (body.product === 'founder' && !body.hold && !isSeat(body.founder_id)) {
        return reply({ error: 'founder_id is required for a Founders payment' }, 400);
      }
      const pubkey = pay[1];
      let row = this.find(pubkey);
      let saved = this.payments.find((p) => p.payment_id === body.payment_id);
      const repeated = !!saved;
      if (saved && saved.pubkey !== pubkey) return reply({ error: 'another account' }, 409);
      if (!saved) {
        const [state, reason] = this.decide(row, body);
        if (state === 'applied' && body.subscription_id && !body.renewal) {
          const others = this.payments.filter(
            (p) =>
              p.pubkey === pubkey &&
              p.state === 'applied' &&
              p.subscription_id &&
              p.subscription_id !== body.subscription_id &&
              !body.checked_subscriptions?.includes(p.subscription_id)
          );
          if (others.length > 0) {
            return reply({
              success: true,
              outcome: 'check_subscriptions',
              subscriptions: others.map((p) => p.subscription_id)
            });
          }
        }
        if (state === 'applied') {
          if (!row)
            this.add({ pubkey, created_at: new Date().toISOString(), subscription_end: '' });
          row = this.find(pubkey)!;
          row.status = 'active';
          row.subscription_end = this.extended(row.subscription_end, body.subscription_months);
          row.payment_id = body.product === 'founder' ? body.founder_id : body.payment_id;
          row.payment_method = body.payment_method;
        }
        saved = { ...body, pubkey, state, reason } as PaymentRow;
        this.payments.push(saved);
      }
      if (failure === 'lost') throw new TypeError('connection lost');
      return reply({
        success: true,
        outcome: saved.state,
        reason: saved.reason,
        repeated,
        handled: this.handled.has(saved.payment_id),
        founder_id: saved.founder_id ?? null,
        founder: seatOf(row),
        member: row ?? null,
        ever_had_name: this.names.has(pubkey)
      });
    }

    const member = url.pathname.match(/^\/api\/members\/([^/]+)$/);
    if (member && !init.method) {
      const row = this.find(member[1]);
      if (!row) return reply({ error: 'Member not found' }, 404);
      return reply({ ...row, payment_id: undefined, founder: this.old ? undefined : seatOf(row) });
    }

    if (url.pathname === '/api/nip05/claim') {
      this.claims.push(body.username);
      this.names.set(body.pubkey, body.username);
      return reply({ success: true });
    }
    const name = url.pathname.match(/^\/api\/nip05\/([^/]+)$/);
    if (name && !init.method) {
      const username = this.names.get(name[1]);
      return username ? reply({ username }) : reply({ error: 'No NIP-05 found' }, 404);
    }

    throw new Error(`Unexpected call: ${init.method ?? 'GET'} ${input}`);
  };
}
