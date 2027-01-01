# Cooking preferences (kitchen profile), beta

Status: **on in production and previews** (`PUBLIC_KITCHEN_PROFILE_ENABLED` is `"true"` in
`wrangler.jsonc`). Where the variable is missing or has any other value, it is off.
Automatic memory has its own flag, also on in both (see "Automatic memory").

One small, editable profile shared by Cheffy, the Meal Planner and Nourish:

| Field | Values | Stored as |
|---|---|---|
| Household servings | whole number 1–24 (the planner's servings bounds) | `householdServings` |
| Maximum time for weeknight dinners | whole minutes, 5–240 | `weeknightMaxMinutes` |
| Prefer recipes that use ingredients already in my pantry | on / off | `pantryFirst: true` (absent when off) |
| Swaps I always make (own switch) | up to 10 pairs, 40 characters each side | `swaps: [{ from, to }]` |

Every field is optional. Code: `src/lib/kitchenProfile/` (pure, unit-tested) and
`src/lib/stores/kitchenProfile.ts` (binds it to the signed-in account).

## What stays on the device

- The profile lives in this browser's `localStorage` under
  `zc.kitchenProfile.v1:<hex pubkey>`, as `{ v: 1, profile }`. An empty profile removes
  the entry.
- The Cheffy toggle ("Use my cooking preferences") is stored per account as
  `zc.kitchenProfile.cheffyToggle.v1:<hex pubkey>`. It is off by default.
- There is no relay event, no server copy, no sync and no transcript storage. Household
  size and the weeknight dinner limit can be learned automatically from the cook's own
  Cheffy messages, on the device (see "Automatic memory" below; the cook can turn it off).
  Everything else comes from the cook's own tap (Preferences, "Remember this" or an
  accepted suggestion). See "Organic memory" below for what is kept alongside the profile.
- The automatic-memory setting (only with `PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED`) and its one-time explanation are stored per account as
  `zc.kitchenProfile.autoMemory.v1:<hex pubkey>` (`{ off?: true, introDone?: true }`;
  absent = on, explanation not yet retired).
- Undo revisions are stored per account as `zc.kitchenProfile.revisions.v1:<hex pubkey>`:
  one random token per field, no values. Forget everything removes them.
- **Several tabs:** all tabs share this storage. Writes start from what is stored now,
  Cheffy request payloads are built from what is stored now, and `storage` events (plus
  window focus) refresh the stores, so a preference forgotten, consent withdrawn or
  automatic memory turned off in one tab holds in every tab. The Preferences editor writes
  only the fields the cook changed, never re-adds a forgotten goal, and keeps an in-progress
  edit when another tab changes a different field. Tests: `kitchenProfileTabs.test.ts`.
- **Account switch:** the store rereads synchronously when `userPublickey` changes, so it
  never holds the previous account's values. **Sign-out:** features read an empty
  profile, and saves are refused. The signed-out account's entry stays on the device under
  its own key, so it is there when that account signs back in. Explicit logout does not
  delete it. Cooks remove it with the clear controls in My Kitchen → Preferences.
- The Meal Planner and Nourish use the profile entirely on the device (form defaults, local
  ranking and display math). They send nothing new. In particular, the saved pantry-first
  preference never sends pantry names.

## Syncing between the cook's devices (off)

Behind `PUBLIC_COOKING_SYNC_ENABLED`, `"false"` in production and previews, and only with
`PUBLIC_KITCHEN_PROFILE_ENABLED`. While it's off, everything above holds. With it on, a cook can
choose to sync household servings, the weeknight limit, pantry first, Keepers and the automatic
memory setting, as one encrypted record on relays. The dietary goal, swaps, picks and sharing
opt-ins never sync. Format and rules: `docs/cooking-sync-contract.md`. Code: `$lib/cookingSync`,
`$lib/services/cookingSyncService`, `$lib/stores/cookingSync`; the page is
`CookingSyncSettings.svelte`.

Before switching it on: Seth's yes to the wording, the privacy page text, and `nos.lol` and
`relay.nostr.net` tested at full size.

## What Cheffy sends to the current provider

Cheffy chat (`POST /api/zappy`) runs on OpenAI's standard API (see [privacy.md](./privacy.md)).
When, and only when, the cook has turned on "Use my cooking preferences":

1. The client works out which saved fields apply to *this* message
   (`cheffyProfileApplicability`):
   - servings and pantry-first: recipe or meal requests, including "I have: …" lists and Surprise Me;
   - the weeknight time limit: recipe requests about dinner, tonight or a weeknight (not Surprise Me);
   - nothing: format mode, and cooking or technique questions ("How do I cook rice?",
     "How do I safely reheat dinner?") unless they also ask for a recipe or idea
     ("Can you suggest a quick dinner?").
   On `/cheffy` the control also has a separate line for Surprise me, which sends in
   hungry mode and ignores the draft, so it can show what that button sends.
2. Fields the message overrides are dropped: a serving count ("for 6", "serves two";
   "for 20 minutes" is a time, not a serving count),
   a time ("in 45 minutes", "slow cooker"), or shopping intent ("I'll go shopping").
3. The request carries an optional `kitchenProfile` object with only those fields,
   for example `{ "householdServings": 3, "pantryFirst": true }`. It holds numbers and a
   boolean, never pantry contents. The only text is usual swaps, with their switch on (below).
   With the toggle off, or when nothing applies, the key is absent and the body is byte-identical to before.
4. The server (only when the flag is `'true'`) validates the object strictly
   (`parseCheffyProfilePayload`: known keys, integer bounds, `pantryFirst === true`) and
   adds one system message (`cheffyProfileSystemNote`) after the main system prompt. It
   tells the model the cook's own words win, and that it has not been told what is in the
   pantry. With the flag off, the field is ignored.
5. Nothing new is stored or logged server-side. The `[ai]` log line is unchanged apart from
   `req_chars`.

The control under the composer lists exactly what will be sent, for example
"Sent to our AI provider (OpenAI) with this message: Household servings: 3 servings ·
Weeknight dinners: Under 25 minutes". It also lists what the message overrides.

### "Remember this"

`detectRememberSuggestions` reads the cook's **own last message** (never Cheffy's reply)
for the three supported statements, for example "Keep weeknight dinners under 25
minutes", "we're a family of four" or "I prefer to use what I already have". A card shows
the exact value, and the current value when it would overwrite one. Saving takes a tap
and goes through `saveKitchenProfileField`, the same function the My Kitchen editor uses.
Nothing else is recognized: no diets, health conditions or other traits.

The card offers only **lasting** statements. A **one-time** request ("dinner for 6
tonight", "I cook for 8 this weekend", "just for tonight…") is never offered
(`preferenceStatementKind`): a one-time marker (tonight, today, this week/weekend, next
week, for now…) wins unless the cook also states a habit (usually, always, from now on,
family of…). Each value is judged by **its own clause** (`preferenceClauses`: sentences,
semicolons, new lines and "but"; commas don't split). So "We usually cook for 4. Just for
tonight, keep weeknight dinners under 15 minutes" offers the household size only.

### One-time requests win for the current chat

`cheffyProfileApplicability` also takes the cook's earlier messages in the chat. A field
any of them overrides ("for 6", "in 45 minutes", "I'll go shopping") stays out of every
later request in that chat, Surprise me included, and the control says "For this chat
only, what you asked earlier wins over your saved …". It's derived from the thread on
screen, so Start over (or a new chat) uses the saved values again. Nothing about it is
stored, and the saved preference never changes.
`earlierRequests` builds that list for both the control and the request, so they always agree. A message
answered on the device with a plan draft counts, although its text isn't sent. Find a dinner doesn't.

## Organic memory: "What Cheffy remembers"

My Kitchen → Preferences opens with **What Cheffy remembers**. The profile is still the only
source of truth, and the editor below it is where values change. For each saved preference
the view shows:

- **the value**, with Edit (jumps to the editor) and Forget;
- **scope**, where it's used (`KITCHEN_PROFILE_SCOPES`), for example "Dinners only: Cheffy
  requests about dinner or tonight…, and meal plans made only of Monday–Friday dinners";
- **how it was learned** (`learnedFrom`): set in Preferences, told to Cheffy and confirmed
  with Remember, or an accepted suggestion, with the day. Entries saved before this shipped
  say so.

Below the list there's **Forget everything**: preferences, notes, picks and the dismissal.

**Stored next to the profile** in the same entry (still `v: 1`; older builds ignore it):
`meta: { <field>: { source: "preferences" | "cheffy" | "suggestion" | "cheffy-auto", on: "YYYY-MM-DD" } }`.
Builds from before automatic memory don't know `cheffy-auto`: they drop that note (the
value stays) and show "Saved before Cheffy kept track…".
A note exists only for a saved field. It's updated only when the value changes, so
re-saving the editor unchanged keeps "learned from Cheffy". No message text is stored.

### Automatic memory (household size and weeknight dinner limit)

**Flags.** Needs both `PUBLIC_KITCHEN_PROFILE_ENABLED` and
`PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED` (`'true'` only; missing or any other value is off).
`wrangler.jsonc`: true in production (`vars`) and in `env.preview.vars`.

**Turning it off again.** Set `PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED` to `"false"` in the
top-level `vars` of `wrangler.jsonc`, change the expected value in
`src/routes/layoutFlags.test.ts`, and deploy. Pages opened or reloaded after that behave as
before automatic memory: no note, no automatic saves, the original "Remember this" card, and
dietary goals only on an explicit "remember … keto". A tab that was already open keeps
automatic memory until it reloads. Preferences already saved stay in the cook's browser,
marked as learned from Cheffy, and can still be edited or forgotten.

**Setting.** On by default while both flags are on; **Automatically remember cooking
preferences** under What Cheffy remembers turns it off (per account, this device). Off
stops automatic saves only: saved entries stay editable and forgettable, and the card
offers household size and weeknight limits for a tap instead.

**One reader for both paths** (`$lib/kitchenProfile/preferenceStatements.ts`,
`readPreferenceStatements`). Automatic memory and the confirmation card use the same
rules, so the card never offers what automatic memory would refuse:

- Only text the cook typed and sent, in `/cheffy` and the floating messenger. Never
  Cheffy's replies, a scanned ingredient list, Surprise me, photo questions, a plan-draft
  message re-sent as chat, or messages over 400 characters (usually pasted text).
- Household size needs a first-person statement ("I usually cook for four", "we're a
  household of three", "our family is 5", "there are 6 of us") or a standing instruction
  ("from now on, plan for 3 people"). After the number only a word for people may follow
  ("people", "of us", "servings"), then the end of the clause, a comma or a habit word. So
  durations ("cook for 15 minutes"), amounts ("2 lbs"), ranges ("2 to 4 people") and
  guests ("8 guests") never read as a household size.
- Weeknight limit: "weeknight" plus a limit word (under, within, no more than, in…) and
  minutes. "I cook for 10 minutes on weeknights" is not a limit.
- A clause is skipped when it is a question (a `?` sentence or a question opening), a
  hypothetical or condition (if, when, might, maybe, thinking about…), a negation ("no more
  than 30 minutes" is a limit, not a negation), past tense, quoted or reported, about
  someone else (my mom, my husband, they…), approximate or a range, one-time (tonight,
  this week…; this wins over "usually" in the same clause), or tied to a day or occasion
  (every Tuesday, weekends, guests, holidays…; day-specific preferences are not
  supported yet).
- Clauses split on sentences, `;`/`:`, "but", and "and/although" before a habit word. So
  "I usually cook for four, but tonight it's just two" reads 4. "I cook for 2 people
  tonight and usually 4" reads 4 through a narrow rule: a habit half ("usually 4") right
  after a household-size mention in the same first-person sentence.
- An explicit refusal anywhere in the message ("Please don't save this", "Don't remember
  this: …", "…but don't remember that", "no need to remember") means nothing from that
  message is saved or offered, for any field. "I don't remember…" (the cook forgetting)
  is not a refusal.
- A number with a decimal point ("1.5 hours", "2,5") is never a count, and the point
  doesn't end a sentence.
- When in doubt the field is left alone: if it also appears in a doubtful clause, in a
  clause with no owner ("Weeknight dinners under 30 minutes."), or with two different
  values. One-time and day-specific clauses don't cast doubt on a lasting one.

**Dietary goals** are never saved automatically. With the flag on, natural statements
("I eat keto", "I'm following a low-carb diet", "I'm trying to eat keto", "we're low
carb") offer a compact card: "Save keto-friendly as a dietary goal? [Save] [Just this
time]", with a total-carb limit when stated. Keto-friendly is the only goal; nothing else
(vegan, allergies, conditions) is read. "Keto dinners this week" stays temporary. Saving
never turns on "Use my cooking preferences" or the separate dietary-goal opt-in.

**Stored:** the value and `{ source: "cheffy-auto", on }` (automatic) or `"cheffy"`
(tapped Save). No message text, nothing logged.

**Shown:** before the first automatic save, one dismissible line near the composer:
"Cheffy can remember how you like to cook. Manage memory." Then one compact line per
change: "Remembered · Cooking for 4 · Undo", "Updated · Weeknight dinners under 30 min ·
Undo". A repeated statement changes nothing and shows nothing.

**Undo** restores the previous value and its note, or removes the entry if there was
none. Every write gives each changed field a new stored revision (shared by all tabs);
Undo applies only while its revision is current and the stored value and note still
match, so it can't overwrite a later message, an edit, a Forget or another Undo, in this
tab or another.

**Session safety (#1066).** Automatic memory runs only after `sessionReadyFor` confirms
the restored session is the account that typed the message, and not for a conversation
cleared meanwhile; `rememberFromCheffyMessage` also refuses a message for an account that
isn't active.

**Planner:** when saved servings or the weeknight limit filled the plan form, the preview
says "Planned for 4 · Weeknight dinners under 30 min." (`plannerProfileSummary`).

Browser walkthroughs: `scripts/qa/auto-memory/demo.mjs` (`AUTO_MEMORY_PLAYWRIGHT_MODULE`,
`AUTO_MEMORY_VIEWPORT=phone`, `AUTO_MEMORY_FLAG=off`) and
`scripts/qa/cheffy-first-send/repro.mjs` (#1066).

### Suggestion prototype: weeknight time limit

After **repeated, deliberate picks** of quick weeknight dinners, the planner page and the
Remembers view show "Keep weeknight dinners under N minutes?" with a reason, for example
"You picked 3 weeknight dinners that take 20–30 minutes for your meal plans in the last 45
days." Save stores it (source `suggestion`); Not for me dismisses it.

- **What counts:** a recipe the cook chose with the planner's recipe picker for a
  Monday–Friday dinner slot, when its total time is known. Prep and cook time each come from
  the `prep_time`/`cook_time` tag, else from the recipe's Details section, so a prep-only tag
  can't hide a long cook time. Clearing that slot, writing a note in it, or replacing the
  recipe with one whose time is unknown takes the pick back. In [Dinner changes](../dinner-changes.md),
  **Choose my own** counts the same way and a suggestion doesn't; picks change only once the dinner is saved. Plans Cheffy generated (`applyGeneratedPlan`) and anything
  Cheffy suggested in chat never count.
- **When it suggests** (`weeknightLimitSuggestion`): at least 3 picks of 40 minutes or less in
  the last 45 days, those quick picks are at least 75% of the timed weeknight dinner picks,
  no limit is saved, and the cook hasn't dismissed it. The value is the slowest quick pick
  rounded up to 5 minutes. A saved limit is never replaced by a suggestion.
- **What's kept** (`zc.kitchenProfile.signals.v1:<hex pubkey>`): per weeknight dinner slot,
  `{ slot: "2026-W51:tue", minutes: 25, on: "2026-12-14" }`, at most 20 entries, none
  older than 45 days. Re-picking a slot replaces its entry. No recipe names or
  coordinates. Expired picks are deleted from storage when the account loads, not just
  hidden. Picks are recorded only while a suggestion is possible (flag on, signed in,
  no limit saved, not dismissed). Accepting or dismissing drops them, and so does forgetting
  a saved weeknight limit. Saving Preferences with the limit left blank does not. A
  dismissal is kept as a date until Forget everything.
- **Never sent.** Notes and signals are read only by the device. Cheffy requests still carry
  only the applicable fields of the profile.

## Meal Planner

"Plan with Cheffy" prefills Servings from the profile, prefills Maximum cooking time only
for weeknight-dinner plans (below), and shows which values came from it. Anything the cook changes applies to that plan only and is
never written back. The meal-plan payload and the grocery contract are unchanged.
Request assembly lives in `src/lib/mealplan/planRequest.ts` (`assemblePlanRequest`).

- **Saved "pantry first" ranks on this device only.** Recipes that use the cook's pantry
  decide which candidates make the capped list (48) and in what order. The request carries
  none of it: no `pantryIngredients`, no `prioritizePantry`, no `usePantry` mode, and each
  candidate's `pantry` match (it names what the cook has) is removed before sending. An
  empty pantry just means no pantry ranking. It never turns on the Use My Pantry chip.
  `planRequest.test.ts` checks this through the client, the meal-plan route and the
  captured provider request.
- **Use My Pantry (the chip) is the manual, per-plan way to send pantry names.** It works as
  it always has, and the form now says so when it's on: "Use My Pantry sends your pantry
  ingredient names to our AI provider (OpenAI) for this plan." That line is shown with or
  without the beta flag, because it describes existing behavior.
- **The weeknight dinner limit fills Max time only when every selected slot is a
  Monday–Friday dinner** (dinner is the only meal slot and no Saturday or Sunday is selected).
  The planner has one max-time field for the whole plan, so for mixed plans, weekend dinners
  or any non-dinner slot, Max time stays unset and the note says the limit isn't applied.
  The modal opens with all seven days selected, so the limit appears once the cook narrows
  the plan to weeknights. Until the cook edits Max time, the value follows slot changes (it
  fills or clears as the selection changes). Once the cook types a value or clears the
  field, that choice is kept for the plan, whatever the slots. Nothing is written back to
  the profile. Logic: `isWeeknightDinnerSelection` / `maxMinutesForSelection` in
  `src/lib/kitchenProfile/planner.ts`.

## Keto-friendly dinner drafts

Same flag. A cook asks Cheffy (full page or floating messenger) for something like
"keto-friendly dinners this week". `parseKetoDinnerRequest` (`src/lib/mealplan/ketoDraft/request.ts`)
needs a keto word, a dinners word and a week phrase. Cheffy then answers **locally**: no
`/api/zappy` call, no trial message, and both bubbles are `localOnly`, so they are left out of
the history sent with later messages. "Ask Cheffy in chat instead" sends it the normal way.
"Open draft in Meal Planner" passes the parsed ask to the planner through an in-memory store
(`ketoDraftHandoff`), not the URL.

**Values.** Servings and weeknight time come from the request if it names them ("for 6",
"within 30 minutes"), otherwise from saved preferences. A request value applies to this
draft only; the saved value stays. A total-carb limit ("under 20g carbs") comes from the
request, otherwise from a saved dietary goal. "Under N g" means < N and "at most N g" (also
"no more than", "max", "≤", or a bare "N g carbs") means ≤ N. The operator is kept on the saved
goal (`carbLimitAtMost`) and can be changed in the draft form and in Preferences. Weekend asks
roll to next week.

**Discovery and ranking are local.** Candidates are the cook's saved recipes plus the
community catalog, all real naddr addresses (`discover.ts`). Nourish is only read: the
device cache first, then published kind-30078 analyses from the Nourish service key
(prompt version `'4'`, newest wins). No scoring requests, no cache writes.

**Evidence and match rules** (`evidence.ts`):

- Each suggestion shows what is known: the author's keto or low-carb tag ("not checked by
  Zap Cooking"), Nourish's estimated **total** carbs per serving, or that nutrition data is
  missing.
- An estimate is usable only if it is not `rough`, servings were parsed, and its content
  hash matches the current recipe.
- Only a usable estimate makes a match, checked against the cook's limit or, without one,
  the default filter shown as "Under 20 g estimated total carbs per serving" (< 20). Grams are
  compared as displayed (whole grams).
- Matches are the only recipes that fill slots automatically.
- An author-tagged recipe without a usable estimate is an **unverified option**. It's listed
  with its evidence, never auto-filled, and never a strict-limit match. The cook can pick one
  for an open dinner, and it is then labeled "Unverified" in the draft.
- A usable estimate that misses the bar is over, whatever the tag says.
- Recipes tagged breakfast, dessert, snack or drink are skipped unless also tagged dinner or
  main. Recipes over the time limit are skipped and counted.
- Net carbs are not used. If the cook mentions them, the card and the draft say that limits
  are on total carbs.

**Adaptations** (`adaptations.ts`) are swaps from a fixed table, such as rice to cauliflower
rice. They are never drafted automatically. They are labeled "Adaptation", carry no carb
estimate (the original's does not apply), and are written to the planner as the original
recipe plus a day-note line describing the swap.

**Drafting.** Monday to Friday dinner slots that are empty get matches. Occupied slots are
kept, and each gap is explained: already planned, day already past, or not enough matches.

**Two approvals.** "Add N dinners to the planner" uses `applyGeneratedPlan(…, 'fill-empty')`
and re-checks occupancy. Grocery additions are a separate preview and button.

**Grocery amounts and servings.** The preview reuses the recipe page's `scaleIngredientLine` to
scale each dinner from its yield (parsed with Nourish's `parseServings`) to the planned servings.
A scaled line is used only when the grocery parser reads the same ingredient and an amount from
it, so ranges like "2-3 cloves" keep their original amount. Before approval, each dinner shows
its planned servings and recipe yield. If the yield is unknown or a range, or no serving count is
set, amounts stay as written. Every item carrying an unscaled amount is labeled "unscaled" in the
preview. The label is not stored on the grocery list, whose format is shared with the mobile
apps. The preview
uses `buildGrocerySnapshot`, so pantry items stay off. Additions are merged into the week's
list, or create one if none exists. They use non-plan occurrence ids (`keto-draft:<day>`) so
the plan-sync hook leaves them alone.

**Dietary goal memory.** `dietaryGoal {id:'keto', maxCarbsPerServing?}` is a fourth profile
field. Cheffy offers to remember it only when the message has an explicit remember or save
verb and a lasting statement ("remember that I eat keto"), never for a one-time ask. It is
editable and forgettable in My Kitchen → What Cheffy remembers, and the row appears only
once a goal is saved. Sending it to the AI provider needs its own opt-in: in Cheffy chat,
"Also share my dietary goal", off by default and reset when the goal is forgotten. In Plan
with Cheffy, an "Add it to this plan" button turns on the Keto chip and says that this sends
it to OpenAI. The goal is never applied automatically.

Known carb-data gaps: estimates can be missing, rough, stale after an edit, or based on an
assumed serving count. Author-tagged recipes without usable estimates are only unverified options. Published analyses may lag. Tags are unverified. Adaptations have no
estimate. Net carbs aren't modeled. Recipes outside the catalog page aren't searched.

## Swaps I always make

Needs `PUBLIC_USUAL_SWAPS_ENABLED` as well (`'true'` only; false in production, true for previews).
A cook types pairs such as "milk → oat milk" in Preferences. Cheffy never adds one. Rules are in
`src/lib/kitchenProfile/swaps.ts`: at most 10, one per ingredient, 40 characters each side, one line of
letters, numbers, spaces and `' & % / -`, with a point only inside a number. They're stored in the
profile entry, so other tabs, account switching, Clear all and Forget everything cover them. What
Cheffy remembers lists each one with Edit and Forget.

- **Sous Chef** (`src/lib/souschef/cook/usualSwap.ts`) shows "You usually use oat milk." beside an
  ingredient in Prep. The whole name has to match, ignoring capitals and plurals. "Coconut milk", "whole
  milk", "milk or cream" and "milk, evaporated" get no note. A line with an approved keto swap keeps
  that one instead. Nothing else on the page changes.
- **Cheffy** gets them with "Use my cooking preferences" on, for the same recipe and meal requests as
  household servings. We can't tell what a recipe will use, so "a pancake recipe" sends every swap
  except those the cook sets aside: "no swaps" or "don't swap anything" drops all of them and "regular milk" drops milk, for
  the rest of that chat. The control lists the ones being sent.
- **On the server** the same rules run again and anything else is dropped. The names are sent as JSON
  in a message with the cook's own role, never in a system message, so swap text has no more
  authority than text typed in the chat. A fixed system note says to read them only as ingredient names, and never to call
  a recipe safe for an allergy because of them. How well the model follows that isn't tested here.
- **Switch off:** saved swaps stay on the device but nothing shows or sends them, and the server
  ignores the field. Forget everything stays on the page while any are stored, and removes them.

## Nourish

When household servings is 2 or more and the score has v4 macros, the result card adds
"For your household of N": the existing per-serving estimate × N. When the recipe's
servings were actually parsed (not the engine's assumed 4), it also compares the yield
("makes 4 servings, so 1 serving left over"). Otherwise the card is the standard one.
Scores, prompt version (`'4'`), the `/api/nourish` request, the published kind-30078 event
and the Nourish cache are untouched. `nourishKitchenProfileParity.test.ts` proves this.

### Carb limit line

Needs `PUBLIC_NOURISH_CARB_LINE_ENABLED` as well (`'true'` only; true in production and previews).
When a carb limit is saved, a recipe's Nourish card adds one line: "About 14 g total
carbs a serving. Your limit is under 20 g." It follows the keto draft's rules (`evidence.ts`): total
carbs, whole grams, "under" is < and "at most" is ≤. If the estimate is missing, rough, made for
an earlier version of the recipe or an earlier Nourish version, or based on assumed servings, the
line says it can't be compared. The text gives the two numbers and no verdict.

It's worked out in `NourishCarbLimitNote.svelte`. Nothing is sent, saved or published, and the
score doesn't change. The keto default of 20 g is never used here, so no saved limit means no line.
Scans on `/nourish` have no recipe to check, so they never show it.

To turn it off, set `PUBLIC_NOURISH_CARB_LINE_ENABLED` to `"false"` in the top-level `vars` in
`wrangler.jsonc`, update `layoutFlags.test.ts` to match, and deploy. The line and its sentence in My
Kitchen disappear. Saved carb limits stay and keep working everywhere else. The same line under
`env.preview.vars` is for previews.

## Turning it on

`PUBLIC_KITCHEN_PROFILE_ENABLED=true` is a plain var: `env.preview.vars` in
`wrangler.jsonc` for preview/staging, top-level `vars` for production. It is read per
request by the root layout (UI) and by `/api/zappy` (server field). Locally,
`PUBLIC_KITCHEN_PROFILE_ENABLED=true pnpm preview` works.
