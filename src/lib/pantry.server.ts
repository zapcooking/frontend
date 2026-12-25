import { env } from '$env/dynamic/private';

/**
 * The address of a Pantry API route. PANTRY_API_URL points a local website at a
 * local Pantry, so that nothing it does can reach the live member list.
 */
export function pantryUrl(path: string): string {
  return (env.PANTRY_API_URL || 'https://pantry.zap.cooking').replace(/\/+$/, '') + path;
}
