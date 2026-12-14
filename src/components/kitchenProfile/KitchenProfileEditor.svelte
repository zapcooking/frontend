<script lang="ts">
  /**
   * Cooking preferences editor (My Kitchen → Preferences).
   *
   * Review, edit and clear each saved field. Saves go through the same
   * store functions Cheffy's "Remember this" uses. Stored on this device
   * only, for the signed-in account.
   */
  import {
    savedKitchenProfile,
    saveKitchenProfileField,
    clearKitchenProfileFieldValue,
    clearKitchenProfile
  } from '$lib/stores/kitchenProfile';
  import {
    HOUSEHOLD_SERVINGS_MAX,
    HOUSEHOLD_SERVINGS_MIN,
    KITCHEN_PROFILE_LABELS,
    WEEKNIGHT_MINUTES_MAX,
    WEEKNIGHT_MINUTES_MIN,
    formatKitchenProfileValue,
    isKitchenProfileEmpty,
    sanitizeHouseholdServings,
    sanitizeWeeknightMinutes,
    type KitchenProfileField
  } from '$lib/kitchenProfile/profile';

  // Number inputs: Svelte hands back a number (or null) once edited.
  let servings: string | number | null = '';
  let minutes: string | number | null = '';
  let pantryFirst = false;
  let error: string | null = null;
  let status: string | null = null;
  let loadedFrom: unknown = null;

  // Refill the form whenever the saved profile changes (first load,
  // account switch, a "Remember this" save in Cheffy).
  $: if ($savedKitchenProfile !== loadedFrom) {
    loadedFrom = $savedKitchenProfile;
    servings =
      $savedKitchenProfile.householdServings !== undefined
        ? String($savedKitchenProfile.householdServings)
        : '';
    minutes =
      $savedKitchenProfile.weeknightMaxMinutes !== undefined
        ? String($savedKitchenProfile.weeknightMaxMinutes)
        : '';
    pantryFirst = $savedKitchenProfile.pantryFirst === true;
  }

  $: empty = isKitchenProfileEmpty($savedKitchenProfile);

  const FIELDS: KitchenProfileField[] = ['householdServings', 'weeknightMaxMinutes', 'pantryFirst'];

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
    const ok =
      (sv === undefined
        ? clearKitchenProfileFieldValue('householdServings')
        : saveKitchenProfileField('householdServings', sv)) &&
      (mv === undefined
        ? clearKitchenProfileFieldValue('weeknightMaxMinutes')
        : saveKitchenProfileField('weeknightMaxMinutes', mv)) &&
      (pantryFirst
        ? saveKitchenProfileField('pantryFirst', true)
        : clearKitchenProfileFieldValue('pantryFirst'));
    status = ok ? 'Saved on this device.' : null;
    if (!ok) error = "Couldn't save on this device. Check that site storage is allowed.";
  }

  function clearField(field: KitchenProfileField) {
    error = null;
    status = clearKitchenProfileFieldValue(field)
      ? `${KITCHEN_PROFILE_LABELS[field]} cleared.`
      : null;
  }

  function clearAll() {
    error = null;
    status = clearKitchenProfile() ? 'All cooking preferences cleared.' : null;
  }
</script>

<div class="flex flex-col gap-6" data-testid="kitchen-profile-editor">
  <section class="flex flex-col gap-2">
    <h2 class="text-xs font-semibold uppercase tracking-wide" style="color: var(--color-caption);">
      Saved now
    </h2>
    {#if empty}
      <p class="text-sm text-caption">No cooking preferences saved yet. Every field is optional.</p>
    {:else}
      <ul class="flex flex-col gap-2">
        {#each FIELDS as field (field)}
          {#if $savedKitchenProfile[field] !== undefined}
            <li
              class="flex items-center justify-between gap-3 px-3 py-2 rounded-xl"
              style="border: 1px solid var(--color-input-border); background-color: var(--color-input-bg);"
            >
              <span class="text-sm" style="color: var(--color-text-primary)">
                <span class="font-medium">{KITCHEN_PROFILE_LABELS[field]}:</span>
                {formatKitchenProfileValue(field, $savedKitchenProfile[field])}
              </span>
              <button
                type="button"
                class="text-sm font-medium text-caption hover:underline"
                aria-label={`Clear ${KITCHEN_PROFILE_LABELS[field]}`}
                on:click={() => clearField(field)}
              >
                Clear
              </button>
            </li>
          {/if}
        {/each}
      </ul>
    {/if}
  </section>

  <form class="flex flex-col gap-4" on:submit|preventDefault={save}>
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
        step="5"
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
      Saved on this device for this account only. They aren't synced or published, and Zap
      Cooking's servers don't keep a copy.
    </p>
    <p>
      Used by the Meal Planner and Nourish on this device. Cheffy sends them to our AI provider
      (OpenAI) only when you turn on “Use my cooking preferences”, and then only the ones that apply
      to your message.
    </p>
  </section>
</div>
