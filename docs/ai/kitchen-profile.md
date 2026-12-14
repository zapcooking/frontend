# Cooking preferences (kitchen profile), Phase 1 beta

Status: **behind `PUBLIC_KITCHEN_PROFILE_ENABLED`, off by default.** No environment sets
it. Production model settings are unchanged.

One small, editable profile shared by Cheffy, the Meal Planner and Nourish:

| Field | Values | Stored as |
|---|---|---|
| Household servings | whole number 1–24 (the planner's servings bounds) | `householdServings` |
| Maximum time for weeknight dinners | whole minutes, 5–240 | `weeknightMaxMinutes` |
| Prefer recipes that use ingredients already in my pantry | on / off | `pantryFirst: true` (absent when off) |

Every field is optional. Code: `src/lib/kitchenProfile/` (pure, unit-tested) and
`src/lib/stores/kitchenProfile.ts` (binds it to the signed-in account).

## What stays on the device

- The profile lives in this browser's `localStorage` under
  `zc.kitchenProfile.v1:<hex pubkey>`, as `{ v: 1, profile }`. An empty profile removes
  the entry.
- The Cheffy toggle ("Use my cooking preferences") is stored per account as
  `zc.kitchenProfile.cheffyToggle.v1:<hex pubkey>`. It is off by default.
- There is no relay event, no server copy, no sync, no transcript storage and no
  automatic learning. Cheffy conversations are not read to build the profile.
- **Account switch:** the store rereads synchronously when `userPublickey` changes, so it
  never holds the previous account's values. **Sign-out:** features read an empty
  profile, and saves are refused. The signed-out account's entry stays on the device under
  its own key, so it is there when that account signs back in. Explicit logout does not
  delete it. Cooks remove it with the clear controls in My Kitchen → Preferences.
- The Meal Planner and Nourish use the profile entirely on the device (form defaults, local
  ranking and display math). They send nothing new. In particular, the saved pantry-first
  preference never sends pantry names.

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
   boolean, never pantry contents or free text. With the toggle off, or when nothing
   applies, the key is absent and the body is byte-identical to before.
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

## Nourish

When household servings is 2 or more and the score has v4 macros, the result card adds
"For your household of N": the existing per-serving estimate × N. When the recipe's
servings were actually parsed (not the engine's assumed 4), it also compares the yield
("makes 4 servings, so 1 serving left over"). Otherwise the card is the standard one.
Scores, prompt version (`'4'`), the `/api/nourish` request, the published kind-30078 event
and the Nourish cache are untouched. `nourishKitchenProfileParity.test.ts` proves this.

## Turning it on

`PUBLIC_KITCHEN_PROFILE_ENABLED=true` is a plain var: `env.preview.vars` in
`wrangler.jsonc` for preview/staging, top-level `vars` for production. It is read per
request by the root layout (UI) and by `/api/zappy` (server field). Locally,
`PUBLIC_KITCHEN_PROFILE_ENABLED=true pnpm preview` works.
