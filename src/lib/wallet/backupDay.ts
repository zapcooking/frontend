/** The day of a backup (unix seconds), short enough for a phone: "Dec 28", with the year if it isn't this one. */
export function backupDay(at: number, now = new Date()): string {
  const day = new Date(at * 1000);
  return day.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(day.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' })
  });
}
