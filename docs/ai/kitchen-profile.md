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
  delete it (see open question 1 in the PR).
- The Meal Planner and Nourish use the profile entirely on the device (form defaults and
  display math). They send nothing new.

## What Cheffy sends to the current provider

Cheffy chat (`POST /api/zappy`) runs on OpenAI's standard API (see [privacy.md](./privacy.md)).
When, and only when, the cook has turned on "Use my cooking preferences":

1. The client works out which saved fields apply to *this* message
   (`cheffyProfileApplicability`):
   - servings and pantry-first: recipe or meal requests, including "I have: …" lists and Surprise Me;
   - the weeknight time limit: messages about dinner, tonight or a weeknight (not Surprise Me);
   - nothing: cooking questions that aren't recipe requests, and format mode.
2. Fields the message overrides are dropped: a serving count ("for 6", "serves two"),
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

"Plan with Cheffy" prefills Servings, Maximum cooking time and **Use My Pantry** from the
profile, and shows which values came from it. Anything the cook changes applies to that
plan only and is never written back. The existing local ranking does the rest
(`filterRecipeCandidates`: time filter, pantry-match ordering). The meal-plan payload,
`MealPlanGenerationRequest` and the grocery contract are unchanged.

- The weeknight limit fills the planner's single max-time field, which applies to every
  meal in that plan. The note says so.
- A profile-sourced "Use My Pantry" never blocks a plan. With an empty pantry it is
  skipped for that plan, with a note. Turning it on still sends pantry names to the
  meal-plan model, as the chip always has. This is the existing planner behavior.
- A profile-sourced pantry chip is not copied into the older device setting
  `zap.cheffy.planningModes`.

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
