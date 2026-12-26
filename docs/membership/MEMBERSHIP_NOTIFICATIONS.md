# Cook+ reminders

Members who pay by Lightning get one private message, 6 to 7 days before their membership ends. Card members and Founders don't.

**Never call `/api/cron/check-expiring-memberships` to test it.** It messages real members.

## How it runs

1. The `zap-cooking-cron` worker (`workers/cron`) calls the website every day at 09:00 UTC.
2. The website reads every member from Pantry and picks who is due (`src/lib/membershipReminders.server.ts`).
3. It saves a row in `membership_reminders` (D1, migration 0017), then sends the message. The row stays even if sending fails, so nobody gets the same reminder twice.
4. If anything fails, the worker messages the admins (`workers/cron/membershipCheck.ts`). The message never says who.

A run that is missed is not made up for later. After a renewal, the new end date gets its own reminder.

## Settings

| Setting | Website | Worker |
|---|---|---|
| `CRON_SECRET` | yes | yes, the same value |
| `NOTIFICATION_PRIVATE_KEY` (hex or nsec) | yes | yes, for messages to the admins |
| `RELAY_API_SECRET` | yes | no |
| `SCHEDULER_DB` | yes | yes |

The website and the worker are deployed separately.

`RELAY_API_SECRET` is Pantry's admin key. Locally, keep it in `.dev.vars` (gitignored), never in `.env` or any file under `src/`. It was changed on 2026-10-08 after a copy shipped to browsers, and `src/lib/noClientSecrets.test.ts` now guards against that.

## Testing

- `pnpm vitest run src/routes/api/cron workers/cron`
- `node scripts/qa/membership-reminder/workerd.mjs` runs it in Cloudflare's own runtime with made-up members. Nothing leaves your computer.
- `/api/cron/test-notification?npub=…` really sends one made-up reminder to that account. Only name your own.
