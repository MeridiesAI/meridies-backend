/** Calendar dates in someone's own time zone. Pure, and importing nothing, so any job can use it. */

/** The calendar date `days` after `now`, in `timeZone`, as YYYY-MM-DD. */
export function localDate(timeZone: string, now = new Date(), days = 0): string {
  const shifted = new Date(now.getTime() + days * 86_400_000);
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(shifted);
  } catch {
    return shifted.toISOString().slice(0, 10);
  }
}
