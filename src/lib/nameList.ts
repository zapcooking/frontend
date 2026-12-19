/** “Party”, or “Party” and “Weekly shop”, or “Party”, “Weekly shop” and 2 more. */
export function nameList(names: readonly string[]): string {
  const [first, second, ...rest] = names.map((name) => `“${name}”`);
  if (rest.length) return `${first}, ${second} and ${rest.length} more`;
  return second ? `${first} and ${second}` : (first ?? '');
}
