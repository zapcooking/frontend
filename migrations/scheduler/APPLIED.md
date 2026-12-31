# Applied migrations — zapcooking-scheduler (D1)

These databases have **no `d1_migrations` table**. Every migration here
has been applied by hand with `wrangler d1 execute --file`, so this file
is the only record of what each database has. Don't run
`wrangler d1 migrations apply` against them: it would try to run 0001
again.

| Migration | `zapcooking-scheduler-preview` (`5ad85ea4…`) | `zapcooking-scheduler` (production, `5d5572d0…`) |
|---|---|---|
| `0001_create_scheduled_events.sql` | applied; date not recorded (after the file landed on 2026-07-22, #566) | applied; date not recorded (after the file landed on 2026-07-22, #566) |
| `0002_create_account_deletion_requests.sql` | 2026-09-23 (#751) | 2026-09-23 (#751) |
| `0003_create_cheffy_trial_turns.sql` | 2026-12-19 | 2026-12-20 00:31 UTC, after #1157 was live; turns free messages on |
| `0004_create_live_sessions.sql` | 2026-11-13 (#952) | 2026-11-13 (#952) |
| `0005_add_live_pass_rejoins.sql` | 2026-11-14 (#967) | 2026-11-14 (#967) |
| `0006_add_live_note_id.sql` | 2026-11-14 (#974) | 2026-11-14 (#974) |
| `0007_live_rollout_and_safety.sql` | 2026-11-14 (#977) | 2026-11-15 (#977) |
| `0008_add_live_watching_counts.sql` | 2026-11-15 (#984) | 2026-11-15 (#984) |
| `0009_live_terms_acceptance.sql` | 2026-11-15 (#986) | 2026-11-15 (#986), after #985 was live |
| `0010_live_metrics.sql` | 2026-11-15 (#991; 25 objects) | 2026-11-15 (#991), after #994 was live (build 4.2.1114) |
| `0011_live_ended_event.sql` | 2026-11-18 (#1012; 25 objects, columns only) | 2026-11-18 (#1012), before merge; 25 objects, columns only |
| `0012_add_scheduled_event_relays.sql` | 2026-11-23 (#1020) | 2026-11-23 (#1020), before merge; verified on production |
| `0013_add_scheduled_event_replaces.sql` | 2026-11-24 (#1026) | 2026-11-24 (#1026), before merge; verified on production |
| `0014_create_rate_counts.sql` | 2026-12-19 (28 objects) | 2026-12-20 00:09 UTC (#1146), before merge; 28 objects |
| `0015_create_note_review_credits.sql` | 2026-12-19 (#1153; 30 objects) | 2026-12-20 00:09 UTC (#1153), before merge; 30 objects |
| `0016_create_kitchen_blogs.sql` | 2026-12-27 (35 objects) | 2026-12-27 21:27 UTC, before kitchen pages are switched on; 35 objects |
| `0017_create_membership_reminders.sql` | 2026-12-29 (36 objects) | 2026-12-29 15:03 UTC; 36 objects; **Cook+ reminders are on** since then: without the table the daily check refuses to send |
| `0018_create_blog_lists.sql` | 2026-12-29 (#1359; 39 objects) | 2026-12-29 18:02 UTC (#1359), before merge; 39 objects |
| `0019_create_survey_responses.sql` | 2026-12-30 (41 objects; columns checked with `pragma_table_info`) | **not applied**: apply before the survey PR merges |

## Applying a new migration

1. Add the file here, numbered next, and make it additive where possible.
2. Apply to **preview first**, and check the feature on a preview
   deployment. Run from a directory with no wrangler config, so the
   database name resolves through the account API, with the org account
   pinned:

   ```sh
   CLOUDFLARE_ACCOUNT_ID=2d2f9386809ef6f9cda581aa16dff31c \
     npx wrangler d1 execute zapcooking-scheduler-preview --remote --file <path>
   ```

3. Then apply to `zapcooking-scheduler` (same command).
4. Add a row to the table above **in the same PR**, with the date for
   each database.

## Checking for drift

The schemas should be identical. Compare them with:

```sh
for DB in zapcooking-scheduler-preview zapcooking-scheduler; do
  CLOUDFLARE_ACCOUNT_ID=2d2f9386809ef6f9cda581aa16dff31c \
    npx wrangler d1 execute $DB --remote --json \
    --command "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name != '_cf_KV' ORDER BY name" \
    | jq '.[0].results' > /tmp/$DB.json   # results only; the rest is per-query timing
done
diff /tmp/zapcooking-scheduler-preview.json /tmp/zapcooking-scheduler.json
```

Any difference means a migration reached one database and not the other.
Last checked 2026-11-15, after 0008 reached both: no drift (22 objects in
each; 0008 adds columns only, no objects). After 0009 reached both
(2026-11-15): no drift (23 objects in each; schemas identical). After 0010 reached both (2026-11-15): no
drift (25 objects in each; schemas identical). After 0011 reached both (2026-11-18): 25
objects in each and the same four new columns on `live_sessions` (checked
with `pragma_table_info`; the full schema diff was not run). After 0014,
0015 and then 0003 reached both (2026-12-20): no drift (31 objects in each;
schemas identical). After 0016 reached both (2026-12-27): no drift
(35 objects in each; schemas identical). After 0017 reached both (2026-12-29):
no drift (36 objects in each; schemas identical). After 0018 reached both
(2026-12-29): no drift (39 objects in each; schemas identical).

Trap: `wrangler d1 execute --file` combined with `--json` returned without
applying anything (2026-11-15, 0008 on production). Apply without `--json`,
then verify with `pragma_table_info`.
