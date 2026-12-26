/**
 * The Cook+ reminder: one private message, 6 to 7 days before a membership ends.
 *
 * It goes to members who pay by Lightning, because nothing charges them again. Card
 * members renew by themselves, and Founders don't end.
 *
 * Published with the raw publisher. NDK can't be created in the Cloudflare build: it
 * stopped the old reminder before it read a single member.
 */
import type { ListedMember } from './founderRegistration.server';
import { fixedFounderNumber } from './fixedFounders.server';
import { ALERT_RELAYS, signDm } from './live/reportAlert.server';
import { planPeriod, renewPath } from './membership/planPeriod';
import type { PublishOptions } from './rawPublish';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** An hour under 6 days, so a run that starts a little late leaves no gap after the last one. */
const FROM_MS = 6 * DAY_MS - HOUR_MS;
const TO_MS = 7 * DAY_MS;
const KEEP_MS = 60 * DAY_MS;
/** Once one relay has it, how long to wait for the rest. */
const PUBLISH: PublishOptions = { graceAfterFirstOkMs: 3000 };

type Database = Pick<NonNullable<NonNullable<App.Platform['env']>['SCHEDULER_DB']>, 'prepare'>;
type Publish = (event: any, relays: string[], opts?: PublishOptions) => Promise<number>;

export interface ReminderDeps {
  members: ListedMember[];
  db: Database;
  /** Hex or nsec. The notification account's key. */
  senderKey: string;
  publish: Publish;
  now?: number;
}

/** Counts only: nothing here says who. */
export interface ReminderSummary {
  /** Lightning members whose membership ends in 6 to 7 days. */
  due: number;
  sent: number;
  /** Tried on an earlier run, for the same end date. */
  already: number;
  failed: number;
  /** In the window, but we can't tell how they pay, so nothing was sent. */
  unclear: number;
}

/** Every Founder, also one whose seat was cancelled. */
const isFounder = (m: ListedMember) =>
  /^(genesis_|founder)/i.test(m.payment_id ?? '') ||
  fixedFounderNumber(m.pubkey.toLowerCase()) !== undefined;

/** Whether this member gets the reminder now. */
export function reminderFor(m: ListedMember, now: number): 'send' | 'skip' | 'unclear' {
  if (m.status !== 'active' || !m.subscription_end) return 'skip';
  const left = Date.parse(m.subscription_end) - now;
  if (!(left > FROM_MS && left <= TO_MS) || isFounder(m)) return 'skip';
  const method = (m.payment_method ?? '').toLowerCase();
  if (method.startsWith('stripe')) return 'skip';
  return method.startsWith('lightning') ? 'send' : 'unclear';
}

type Term = Pick<ListedMember, 'pubkey' | 'subscription_start' | 'subscription_end'>;

export function reminderText(term: Omit<Term, 'pubkey'>, now: number): string {
  const end = new Date(term.subscription_end);
  const link = renewPath(planPeriod(term.subscription_start, term.subscription_end));
  const days = Math.ceil((end.getTime() - now) / DAY_MS);
  const date = end.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC'
  });
  return `⚡ Your Zap Cooking membership is due for renewal in ${days} day${days !== 1 ? 's' : ''}
(${date})
Renew to continue your Zap Cooking membership without interruption.
🔗 Renew here: https://zap.cooking${link}
We're glad you're cooking with us 🍳`;
}

const signReminder = (term: Term, senderKey: string, now: number) =>
  signDm(reminderText(term, now), senderKey, term.pubkey, Math.floor(now / 1000));

/** A second try publishes the same message, so nobody can get two. */
async function publishTwice(event: ReturnType<typeof signDm>, publish: Publish): Promise<void> {
  try {
    await publish(event, ALERT_RELAYS, PUBLISH);
  } catch {
    await publish(event, ALERT_RELAYS, PUBLISH);
  }
}

/** One reminder now, with nothing saved. For the test address. */
export async function sendReminder(
  term: Term,
  { senderKey, publish, now = Date.now() }: Pick<ReminderDeps, 'senderKey' | 'publish' | 'now'>
): Promise<void> {
  await publishTwice(signReminder(term, senderKey, now), publish);
}

async function reminderId(pubkey: string, end: number): Promise<string> {
  const bytes = new TextEncoder().encode(`reminder:${pubkey}:${new Date(end).toISOString()}`);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Remind everyone who is due. The row is saved before the message goes out, and stays if
 * sending fails: a relay may have the message without saying so, and nobody should get it
 * twice. A message that can't be signed or a row that can't be saved counts as failed, sends
 * nothing to that member, and doesn't stop the others.
 */
export async function sendReminders(deps: ReminderDeps): Promise<ReminderSummary> {
  const { members, db, senderKey, publish } = deps;
  const now = deps.now ?? Date.now();
  await db.prepare('DELETE FROM membership_reminders WHERE expires_at < ?').bind(now).run();

  const summary: ReminderSummary = { due: 0, sent: 0, already: 0, failed: 0, unclear: 0 };
  for (const member of members) {
    const decision = reminderFor(member, now);
    if (decision === 'unclear') summary.unclear++;
    if (decision !== 'send') continue;
    summary.due++;
    try {
      const pubkey = member.pubkey.toLowerCase();
      const end = Date.parse(member.subscription_end);
      // Signed first: a wrong key must not use up their reminder.
      const event = signReminder({ ...member, pubkey }, senderKey, now);
      const saved = await db
        .prepare(
          'INSERT INTO membership_reminders (id, tried_at, expires_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING'
        )
        .bind(await reminderId(pubkey, end), now, end + KEEP_MS)
        .run();
      if (saved.meta.changes === 0) {
        summary.already++;
        continue;
      }
      await publishTwice(event, publish);
      summary.sent++;
    } catch (error) {
      summary.failed++;
      console.error('[Reminders] one was not sent:', (error as Error)?.message ?? error);
    }
  }
  return summary;
}
