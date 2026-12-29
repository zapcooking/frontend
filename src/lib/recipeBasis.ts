import { recipeIdentifierOf, isDraftsOwnAddress } from '$lib/recipeAddress';

/** One published version: its date (seconds) and id. */
export interface RecipeVersion {
  id: string;
  at: number;
}

/**
 * What a recipe in the editor is based on, so that publishing it never replaces a
 * version the cook hasn't seen. Kept with its draft.
 */
export interface RecipeBasis {
  /** Started here from nothing. */
  isNew?: true;
  /** The version being edited, or a newer one the cook chose to replace. */
  version?: RecipeVersion;
  /** Date of a deletion the cook chose to publish after. */
  deletedAt?: number;
  /** What was sent from here. A try can reach a relay and still look failed. */
  sent?: RecipeVersion[];
}

/** Drafts of edits opened just now without being able to look for a newer version, by id. */
export const openedUnchecked = new Set<string>();

/** Far more tries than anyone makes. */
const MAX_SENT = 20;

export function withSent(basis: RecipeBasis | undefined, sent: RecipeVersion): RecipeBasis {
  const before = (basis?.sent ?? []).filter((v) => v.id !== sent.id);
  return { ...basis, sent: [...before, sent].slice(-MAX_SENT) };
}

/** An edit has to be dated after all of these, or relays keep what it replaces. */
export const newestDate = (basis: RecipeBasis | undefined): number =>
  Math.max(
    0,
    basis?.version?.at ?? 0,
    basis?.deletedAt ?? 0,
    ...(basis?.sent ?? []).map((v) => v.at)
  );

/**
 * Does publishing this change a recipe that's out already? Drafts from before they had a
 * basis don't say. A new recipe's address ends like its own draft's id, and an edit keeps
 * the address the recipe had.
 */
export function isRecipeEdit(
  recipe: { basis?: RecipeBasis; address?: string; publishedAt?: number; draftId: string | null },
  pubkey: string
): boolean {
  const { basis, address, publishedAt, draftId } = recipe;
  if (!recipeIdentifierOf(address, pubkey)) return false; // Gets an address of its own.
  if (basis?.version) return true;
  if (basis?.isNew) return false;
  return !!publishedAt || !draftId || !isDraftsOwnAddress(address, draftId);
}

const isVersion = (v: unknown): v is RecipeVersion =>
  typeof (v as RecipeVersion)?.id === 'string' && Number.isFinite((v as RecipeVersion).at);

/** From a draft that came from a relay. */
export function parseRecipeBasis(value: unknown): RecipeBasis | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const basis: RecipeBasis = {};
  if (raw.isNew === true) basis.isNew = true;
  if (isVersion(raw.version)) basis.version = { id: raw.version.id, at: raw.version.at };
  if (Number.isFinite(raw.deletedAt)) basis.deletedAt = raw.deletedAt as number;
  if (Array.isArray(raw.sent)) {
    basis.sent = raw.sent.filter(isVersion).map(({ id, at }) => ({ id, at }));
  }
  return Object.keys(basis).length ? basis : undefined;
}
