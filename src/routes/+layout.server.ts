import { env as privateEnv } from '$env/dynamic/private';
import { env } from '$env/dynamic/public';
import { kitchenPagesOn } from '$lib/kitchenPage/access.server';
import type { LayoutServerLoad } from './$types';

export const ssr = true;

export const load: LayoutServerLoad = async () => {
  // Pass PUBLIC_MEMBERSHIP_ENABLED to client for UI gating
  return {
    membershipEnabled: env.PUBLIC_MEMBERSHIP_ENABLED || 'false',
    // "Get the app" banner: off unless PUBLIC_APP_BANNER_ENABLED is 'true'.
    // The value is a plain var in wrangler.jsonc (one per environment),
    // read per request, so switching it is a one-line config change.
    appBannerEnabled: env.PUBLIC_APP_BANNER_ENABLED || 'false',
    // Cooking preferences beta (My Kitchen → Preferences, Cheffy, planner,
    // Nourish). Off unless PUBLIC_KITCHEN_PROFILE_ENABLED is 'true'.
    kitchenProfileEnabled: env.PUBLIC_KITCHEN_PROFILE_ENABLED || 'false',
    // Sous Chef cooking (Prep and Cook views, "Cook with Sous Chef" on the
    // recipe page and planned meals). Off unless PUBLIC_SOUS_CHEF_COOK_ENABLED is 'true'.
    sousChefCookEnabled: env.PUBLIC_SOUS_CHEF_COOK_ENABLED || 'false',
    // Cheffy automatic cooking memory (needs the cooking preferences flag
    // too). Off unless PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED is 'true'.
    cheffyAutoMemoryEnabled: env.PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED || 'false',
    // Nourish carb line (docs/ai/kitchen-profile.md): needs the cooking preferences
    // flag too. Off unless PUBLIC_NOURISH_CARB_LINE_ENABLED is 'true'.
    nourishCarbLineEnabled: env.PUBLIC_NOURISH_CARB_LINE_ENABLED || 'false',
    // "Swaps I always make" (docs/ai/kitchen-profile.md): needs the cooking preferences
    // flag too. Off unless PUBLIC_USUAL_SWAPS_ENABLED is 'true'.
    usualSwapsEnabled: env.PUBLIC_USUAL_SWAPS_ENABLED || 'false',
    // Keepers ("Make again" in Sous Chef, Find a dinner in Cheffy, My Kitchen →
    // Keepers). Needs the Sous Chef cooking flag too. Off unless
    // PUBLIC_KEEPERS_ENABLED is 'true'.
    keepersEnabled: env.PUBLIC_KEEPERS_ENABLED || 'false',
    // Syncing cooking preferences and favorites (docs/cooking-sync-contract.md): needs the
    // cooking preferences flag too. Off unless PUBLIC_COOKING_SYNC_ENABLED is 'true'.
    cookingSyncEnabled: env.PUBLIC_COOKING_SYNC_ENABLED || 'false',
    // Dinner changes (Meal Planner → a planned dinner → Change this dinner).
    // Off unless PUBLIC_DINNER_CHANGES_ENABLED is 'true'.
    dinnerChangesEnabled: env.PUBLIC_DINNER_CHANGES_ENABLED || 'false',
    // Taste Test (docs/taste-test.md): a recipe, then a grocery list, from Cheffy.
    // Off unless PUBLIC_TASTE_TEST_ENABLED is 'true'.
    tasteTestEnabled: env.PUBLIC_TASTE_TEST_ENABLED || 'false',
    // Ask Cheffy about the recipe you're looking at.
    // Off unless PUBLIC_ASK_CHEFFY_RECIPE_ENABLED is 'true'.
    askCheffyRecipeEnabled: env.PUBLIC_ASK_CHEFFY_RECIPE_ENABLED || 'false',
    // Cooks' public pages (/kitchen/<name>). Off unless KITCHEN_PAGES_ENABLED is 'true'.
    kitchenPagesEnabled: kitchenPagesOn(privateEnv)
  };
};
