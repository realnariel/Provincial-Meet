export const MEET_DATE = "December 6–9, 2026";
export const MEET_OPENING_AT = "2026-12-06T00:00:00+08:00";
export const MEET_VENUE = "Candijay, Bohol";
export const MEET_FINALIZED = true;

export function databaseTimestamp(value: string) {
  const hasTimeZone = /[zZ]|[+-]\d\d:\d\d$/.test(value);
  return new Date(hasTimeZone ? value : `${value}Z`);
}

export function latestCompletedEventDate(
  events: { status: string; updatedat: string | null }[],
): Date | null {
  const latest = events
    .filter((event) => event.status === "Completed" && event.updatedat)
    .sort((a, b) => (b.updatedat ?? "").localeCompare(a.updatedat ?? ""))[0];
  if (!latest?.updatedat) return null;
  const parsed = databaseTimestamp(latest.updatedat);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}
