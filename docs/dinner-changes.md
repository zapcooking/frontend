# Dinner changes

Status: **on in production and previews** (`PUBLIC_DINNER_CHANGES_ENABLED` is `"true"` in
`wrangler.jsonc`). Where the variable is missing or has any other value, it is off.

## Turning it off

Set `PUBLIC_DINNER_CHANGES_ENABLED` to `"false"` in `vars` in `wrangler.jsonc`, update
`layoutFlags.test.ts` to match, and deploy. The same line under `env.preview.vars` is for previews.
**Replace recipe** comes back, and dinners already changed stay changed.

The automatic grocery sync also goes back to how it was: after any planner edit, or when a week's
list is opened, items for meals no longer on the plan are removed without asking, checked or not. That
includes items left behind by a dinner change whose groceries didn't save. Rows the cook chose to keep
stay until Add Week.

## Where it is

Meal Planner → a planned dinner, today or later → **Change this dinner**. The cook picks a
replacement, reviews what it does to the week and the grocery list, and approves. Nothing is saved
before that. It takes the place of **Replace recipe** there; other meals, empty dinners and past days
keep today's controls.

Code: `src/lib/mealplan/dinnerChange/` (`review.ts` is pure, `save.ts` takes its relays and stores as
`deps`) and `src/components/planner/DinnerChangeModal.svelte`.

## Saving

Every approval and every retry does all of this, in order (`save.ts`):

1. Save this device's pending edits.
2. Read the week and the list from relays again (`services/relayRecheck.ts`). Every connected write
   relay must answer, and at least half of all of them. A timeout, a locked event, no plan for the
   week, or a version older than one already seen means **couldn't check**, and nothing is saved. It
   never means "empty". When it isn't known which list is the week's, every page of the cook's lists
   is read (`services/ownRecords.ts`), and the same goes: a connected relay that stops answering
   means **couldn't check**.
3. Compare with what was reviewed. If that dinner or any grocery row differs, save nothing and show
   the new review.
4. Save the dinner, from the week just read. Only that slot changes.
5. Save the groceries once, from the list just read.

Each save is dated after the version it replaces. If a save fails, the relays are read again, in case
it worked without an answer. If that can't be confirmed either way, the screen says so.

## Rows that stay put

No saved field was added. An item's `sources` say which meal each share is for (`tue:dinner`). When
the cook leaves a row off, its meal shares become `kept:tue:dinner`. The sync doesn't match that to a
meal, so later planner edits leave the item alone. Add Week rebuilds it.

With the flag on, the automatic sync after a planner edit only drops the shares of the meals that
edit took off the plan, found by comparing the plan before and after it. So if a dinner saves and its
groceries don't, the old dinner's items stay until the cook changes that dinner again and approves,
removes them, or taps Add Week. Opening a grocery list has no edit behind it, so it removes nothing.
If the lists aren't loaded when an edit takes a meal off the plan, they're loaded then.

The sync also leaves alone checked items, items without source details, and rows that lose nothing. If
nothing changes, it publishes nothing.

## Known limits

- Add Week rebuilds recipe items from the whole plan, at amounts as written. Retrying recipes that
  couldn't be loaded does the same.
- Approving a change to an amount the cook typed by hand replaces that amount. The review shows it.
- If the dinner saves and the groceries don't, and the cook closes instead of trying again, the old
  dinner's items stay on the list, and the new dinner's are only added by Add Week.
- A meal taken off the plan on a device without this sync, or in a tab closed before its lists load,
  keeps its groceries. Opening the list no longer cleans them up.
- If a connected write relay doesn't answer, nothing can be saved until it does or it disconnects.
- Two devices approving at the same moment, after both checks, can still overwrite each other.
- Android edits can drop source details. Those items are listed for the cook to check.

## Tests

`save.test.ts` runs the real services and stores against an in-memory relay.
`scripts/qa/dinner-changes/demo.mjs` is the browser run: throwaway keys, and relays answered in the page.
`scripts/qa/dinner-changes/real-relays.mjs` uses a throwaway account on the app's real default relays,
and times the check on each relay.
