<script lang="ts">
  /**
   * Cooking preferences editor (My Kitchen → Preferences).
   *
   * Review, edit and clear each saved field. Saves go through the same
   * store functions Cheffy's "Remember this" uses. Stored on this device
   * only, for the signed-in account.
   */
  import { userPublickey } from '$lib/nostr';
  import {
    savedKitchenProfile,
    saveKitchenProfileField,
    clearKitchenProfileFieldValue,
    clearKitchenProfile
  } from '$lib/stores/kitchenProfile';
  import { cookingSyncOn } from '$lib/cookingSync/flag';
  import {
    CARB_LIMIT_MAX,
    CARB_LIMIT_MIN,
    HOUSEHOLD_SERVINGS_MAX,
    HOUSEHOLD_SERVINGS_MIN,
    WEEKNIGHT_MINUTES_MAX,
    WEEKNIGHT_MINUTES_MIN,
    isKitchenProfileEmpty,
    sanitizeCarbLimit,
    sanitizeHouseholdServings,
    sanitizeWeeknightMinutes,
    type KitchenProfile
  } from '$lib/kitchenProfile/profile';

  // Number inputs: Svelte hands back a number (or null) once edited.
  let servings: string | number | null = '';
  let minutes: string | number | null = '';
  let pantryFirst = false;
  // Dietary goal: only editable once the cook has saved one (by asking
  // Cheffy to remember it). The editor never offers a diet on its own.
  let hasGoal = false;
  let keepGoal = false;
  let carbLimit: string | number | null = '';
  /** "Under" (<) or "At most" (≤). */
  let carbAtMost = false;
  let error: string | null = null;
  let status: string | null = null;
  let loadedFrom: unknown = null;

  /** The form values for a saved profile, as strings and booleans. */
  function formFor(p: KitchenProfile) {
    return {
      servings: p.householdServings !== undefined ? String(p.householdServings) : '',
      minutes: p.weeknightMaxMinutes !== undefined ? String(p.weeknightMaxMinutes) : '',
      pantryFirst: p.pantryFirst === true,
      hasGoal: p.dietaryGoal !== undefined,
      keepGoal: p.dietaryGoal !== undefined,
      carbLimit: p.dietaryGoal?.maxCarbsPerServing !== undefined ? String(p.dietaryGoal.maxCarbsPerServing) : '',
      carbAtMost: p.dietaryGoal?.carbLimitAtMost === true
    };
  }
  /** What the form showed when it was last filled from the saved profile. */
  let shown = formFor({});
  const text = (v: string | number | null) => (v == null ? '' : String(v).trim());

  // Refill the form whenever the saved profile changes (first load, a save
  // in Cheffy, or a change in another tab). A field the cook is editing
  // keeps their edit; the others follow what is saved. Another account
  // starts from its own saved values and never carries edits over.
  let loadedAccount: string | null | undefined;
  $: refill($savedKitchenProfile, $userPublickey);

  function refill(saved: KitchenProfile, account: string | null | undefined) {
    if (saved === loadedFrom && account === loadedAccount) return;
    const reset = loadedFrom === null || account !== loadedAccount;
    loadedFrom = saved;
    loadedAccount = account;
    const next = formFor(saved);
    const untouched = (now: string | boolean, was: string | boolean) => reset || now === was;
    if (untouched(text(servings), shown.servings)) servings = next.servings;
    if (untouched(text(minutes), shown.minutes)) minutes = next.minutes;
    if (untouched(pantryFirst, shown.pantryFirst)) pantryFirst = next.pantryFirst;
    // A goal forgotten elsewhere is gone here too: the editor never adds one.
    hasGoal = next.hasGoal;
    if (!next.hasGoal || untouched(keepGoal, shown.keepGoal)) keepGoal = next.keepGoal;
    if (!next.hasGoal || untouched(text(carbLimit), shown.carbLimit)) carbLimit = next.carbLimit;
    if (!next.hasGoal || untouched(carbAtMost, shown.carbAtMost)) carbAtMost = next.carbAtMost;
    shown = next;
  }

  $: empty = isKitchenProfileEmpty($savedKitchenProfile);

  function save() {
    error = null;
    status = null;
    const s = servings == null ? '' : String(servings).trim();
    const m = minutes == null ? '' : String(minutes).trim();
    const sv = s ? sanitizeHouseholdServings(Number(s)) : undefined;
    const mv = m ? sanitizeWeeknightMinutes(Number(m)) : undefined;
    if (s && (sv === undefined || !/^\d+$/.test(s))) {
      error = `Household servings must be a whole number from ${HOUSEHOLD_SERVINGS_MIN} to ${HOUSEHOLD_SERVINGS_MAX}.`;
      return;
    }
    if (m && (mv === undefined || !/^\d+$/.test(m))) {
      error = `Weeknight dinner time must be a whole number of minutes from ${WEEKNIGHT_MINUTES_MIN} to ${WEEKNIGHT_MINUTES_MAX}.`;
      return;
    }
    const c = carbLimit == null ? '' : String(carbLimit).trim();
    const cv = c ? sanitizeCarbLimit(Number(c)) : undefined;
    if (keepGoal && c && (cv === undefined || !/^\d+$/.test(c))) {
      error = `The carb limit must be a whole number of grams from ${CARB_LIMIT_MIN} to ${CARB_LIMIT_MAX}.`;
      return;
    }
    // Only fields the cook changed are written, so a form opened before a
    // change in another tab can't put back what was edited or forgotten there.
    const goalChanged =
      keepGoal !== shown.keepGoal || c !== shown.carbLimit || carbAtMost !== shown.carbAtMost;
    const ok =
      (s === shown.servings ||
        (sv === undefined
          ? clearKitchenProfileFieldValue('householdServings')
          : saveKitchenProfileField('householdServings', sv))) &&
      (m === shown.minutes ||
        (mv === undefined
          ? clearKitchenProfileFieldValue('weeknightMaxMinutes')
          : saveKitchenProfileField('weeknightMaxMinutes', mv))) &&
      (pantryFirst === shown.pantryFirst ||
        (pantryFirst
          ? saveKitchenProfileField('pantryFirst', true)
          : clearKitchenProfileFieldValue('pantryFirst'))) &&
      (!hasGoal ||
        !goalChanged ||
        (keepGoal
          ? saveKitchenProfileField(
              'dietaryGoal',
              {
                id: 'keto',
                ...(cv !== undefined ? { maxCarbsPerServing: cv } : {}),
                ...(cv !== undefined && carbAtMost ? { carbLimitAtMost: true as const } : {})
              },
              'preferences',
              { onlyIfSaved: true }
            )
          : clearKitchenProfileFieldValue('dietaryGoal')));
    status = ok ? 'Saved on this device.' : null;
    if (!ok) error = "Couldn't save on this device. Check that site storage is allowed.";
  }

  function clearAll() {
    error = null;
    status = clearKitchenProfile() ? 'All cooking preferences cleared.' : null;
  }
</script>

<div class="flex flex-col gap-6" data-testid="kitchen-profile-editor">
  <!-- Saved values, scopes and Forget live in "What Cheffy remembers" above. -->
  <h2 class="text-xs font-semibold uppercase tracking-wide" style="color: var(--color-caption);">
    Edit preferences
  </h2>
  <form class="flex flex-col gap-4" id="kitchen-profile-form" on:submit|preventDefault={save}>
    <label class="flex flex-col gap-1">
      <span class="text-sm font-medium" style="color: var(--color-text-primary)"
        >Household servings</span
      >
      <span class="text-xs text-caption">How many people you usually cook for.</span>
      <input
        class="input w-40"
        type="number"
        inputmode="numeric"
        min={HOUSEHOLD_SERVINGS_MIN}
        max={HOUSEHOLD_SERVINGS_MAX}
        step="1"
        placeholder="e.g. 4"
        bind:value={servings}
        name="householdServings"
      />
    </label>

    <label class="flex flex-col gap-1">
      <span class="text-sm font-medium" style="color: var(--color-text-primary)"
        >Maximum time for weeknight dinners</span
      >
      <span class="text-xs text-caption">Total minutes, prep and cooking.</span>
      <input
        class="input w-40"
        type="number"
        inputmode="numeric"
        min={WEEKNIGHT_MINUTES_MIN}
        max={WEEKNIGHT_MINUTES_MAX}
        step="1"
        placeholder="e.g. 30"
        bind:value={minutes}
        name="weeknightMaxMinutes"
      />
    </label>

    <label class="flex items-start gap-2">
      <input type="checkbox" class="mt-1" bind:checked={pantryFirst} name="pantryFirst" />
      <span class="text-sm" style="color: var(--color-text-primary)">
        Prefer recipes that use ingredients already in my pantry
      </span>
    </label>

    {#if hasGoal}
      <fieldset class="flex flex-col gap-2" data-testid="profile-dietary-goal">
        <label class="flex items-start gap-2">
          <input type="checkbox" class="mt-1" bind:checked={keepGoal} name="dietaryGoal" />
          <span class="text-sm" style="color: var(--color-text-primary)">
            Dietary goal: keto-friendly
          </span>
        </label>
        {#if keepGoal}
          <label class="flex flex-col gap-1 pl-6">
            <span class="text-sm font-medium" style="color: var(--color-text-primary)"
              >Strict carb limit (optional)</span
            >
            <span class="text-xs text-caption"
              >Grams of total carbs per serving, as estimated by Nourish. “Under” means less than
              the number; “At most” includes it. Net carbs aren’t supported.</span
            >
            <span class="flex gap-2">
              <select
                class="input text-sm"
                bind:value={carbAtMost}
                aria-label="Carb limit comparison"
                name="carbLimitAtMost"
              >
                <option value={false}>Under</option>
                <option value={true}>At most</option>
              </select>
              <input
                class="input w-40"
                type="number"
                inputmode="numeric"
                min={CARB_LIMIT_MIN}
                max={CARB_LIMIT_MAX}
                step="1"
                placeholder="e.g. 20"
                bind:value={carbLimit}
                name="maxCarbsPerServing"
              />
            </span>
          </label>
        {/if}
      </fieldset>
    {/if}

    {#if error}
      <p class="text-sm text-red-500" role="alert">{error}</p>
    {/if}
    {#if status}
      <p class="text-sm text-caption" role="status">{status}</p>
    {/if}

    <div class="flex flex-wrap items-center gap-3">
      <button
        type="submit"
        class="inline-flex items-center gap-2 px-4 py-2 rounded-full text-sm font-medium text-on-action bg-gradient-to-r from-action to-action hover:from-action-hover hover:to-action-hover transition-all"
      >
        Save preferences
      </button>
      {#if !empty}
        <button
          type="button"
          class="text-sm font-medium text-caption hover:underline"
          on:click={clearAll}
        >
          Clear all
        </button>
      {/if}
    </div>
  </form>

  <section class="flex flex-col gap-1 text-xs text-caption">
    <p>
      {#if $cookingSyncOn}
        Synced with your other devices, encrypted so only you can read them. Your dietary goal and
        swaps stay on this device. Zap Cooking's servers don't keep a copy.
      {:else}
        Saved on this device for this account only. They aren't synced or published, and Zap
        Cooking's servers don't keep a copy.
      {/if}
    </p>
    <p>
      You can choose what to share with Cheffy in chat.
    </p>
  </section>
</div>
