/**
 * Both entry points open Sous Chef the same way: save the cooking context
 * in this tab's session storage under a fresh id and go to the cook page.
 */
import { goto } from '$app/navigation';
import { cookHref, newCookSessionId, saveCookingContext, type CookingContext } from './context';

export function openSousChefCooking(ctx: CookingContext): void {
  const id = newCookSessionId();
  let saved = false;
  try {
    saved = saveCookingContext(sessionStorage, id, ctx);
  } catch {
    saved = false;
  }
  // Without storage the page still opens the recipe as written, and says so.
  void goto(
    saved ? cookHref(ctx, id) : `/souschef/cook?${new URLSearchParams({ recipe: ctx.recipe })}`
  );
}
