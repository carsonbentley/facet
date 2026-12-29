// The clock on the wall in the Wasatch. The page asks for the sun by a
// date and a time of day in mountain time; `solar.ts` takes a moment in
// UTC. This file turns one into the other and knows nothing about the sun.
// The browser's own time zone tables say when the clocks change, so there
// is no rule for daylight time written here to go out of date.

const ZONE = "America/Denver";
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_DAY = 1440;

const PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

const SPOKEN = new Intl.DateTimeFormat("en-US", {
  timeZone: ZONE,
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

const BARE = new Intl.DateTimeFormat("en-US", {
  timeZone: ZONE,
  hour: "numeric",
  minute: "2-digit",
});

/** A date and a time of day as a wall clock and a calendar show them. */
export interface WallTime {
  /** The calendar date, as "2026-12-21". */
  date: string;
  /** Minutes since midnight, 0 to 1439. */
  minutes: number;
}

/**
 * The mountain-time clock at a moment (milliseconds since 1970), as if it
 * were a moment in UTC: what the wall shows, as one number.
 */
function wallAsUtc(ms: number): number {
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(PARTS.formatToParts(ms).find((found) => found.type === type)?.value);
  return Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
}

/** What the calendar and the clock in the Wasatch show at a moment. */
export function mountainWallTime(ms: number): WallTime {
  const wall = new Date(wallAsUtc(ms));
  return {
    date: wall.toISOString().slice(0, 10),
    minutes: wall.getUTCHours() * 60 + wall.getUTCMinutes(),
  };
}

/**
 * The moment, in milliseconds since 1970, at which the clock in the Wasatch
 * shows `minutes` past midnight on `date`. Null if `date` is not a date.
 *
 * Two hours of the year are odd. On the night in November when the clocks
 * go back, 1:00 to 2:00 happens twice, and this gives the first time
 * round, in daylight time. On the night in March when they go forward,
 * 2:00 to 3:00 never happens, and this gives the hour before it, 1:00 to
 * 2:00. Both are at night, when the sun is down either way.
 */
export function mountainMoment(date: string, minutes: number): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const wanted = Date.UTC(year, month - 1, day) + minutes * MS_PER_MINUTE;
  // A day that is not on the calendar, such as 31 February.
  if (new Date(wanted - minutes * MS_PER_MINUTE).getUTCDate() !== day) return null;

  // Mountain time is 6 or 7 hours behind UTC. Start from the nearer guess
  // that is too early and move by however far the wall is from what was
  // asked. The second pass matters only across a change of the clocks.
  let moment = wanted + 6 * 60 * MS_PER_MINUTE;
  for (let pass = 0; pass < 2; pass++) moment += wanted - wallAsUtc(moment);
  return moment;
}

/** A moment as the clock in the Wasatch reads it, with its zone: "2:30 PM MST". */
export function mountainClock(ms: number): string {
  return SPOKEN.format(ms);
}

/** The same without the zone, for a line that has already said it: "2:30 PM". */
export function mountainHour(ms: number): string {
  return BARE.format(ms);
}

/** The time of day nearest `minutes` that is a whole number of `step` minutes, within the day. */
export function snapMinutes(minutes: number, step: number): number {
  const snapped = Math.round(minutes / step) * step;
  return Math.min(MINUTES_PER_DAY - step, Math.max(0, snapped));
}
