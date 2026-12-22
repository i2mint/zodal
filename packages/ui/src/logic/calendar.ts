/**
 * Calendar logic (i2mint/zodal#192): dated items laid out in the week rows of a month.
 *
 * `monthGrid(items, { month, datesOf })` places each item in the weeks it touches, as a bar with a
 * lane (its row in the week), clipped at the week's edges, and says what is not drawn: bars past
 * `maxLanes` (per day, for a "+n"), and items with no day, longer than `maxDays`, or with dates that
 * cannot be read. Pure data for any renderer: no DOM, no date library, no dependency.
 *
 * A day is a `YYYY-MM-DD` string and a month a `YYYY-MM` string, with no time and no zone, so nothing
 * shifts by a day. Ends are inclusive: `{ start: '2026-12-24', end: '2026-12-26' }` is three days.
 * Arithmetic goes through `Date.UTC`, wording through `Intl.DateTimeFormat`. For an instant (a
 * `Date`, a timestamp), `dayOf(value, timeZone)` says which day it is, and `dayOf(Date.now())` is today.
 */

/** A calendar day, `YYYY-MM-DD`. */
export type Day = string;
/** A calendar month, `YYYY-MM`. */
export type Month = string;
/** `0` Sunday to `6` Saturday, as `Date.getDay`. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/** When an item takes place. */
export interface ItemDates {
  /** Its first day. Absent: it has no day yet, and is not placed on one. */
  start?: Day | null;
  /** Its last day, inclusive. Absent: `start`. */
  end?: Day | null;
  /** The days are a guess: draw it so that it is told from a confirmed one, and not by colour alone. */
  approximate?: boolean;
}

/** One item in one week row. */
export interface CalendarBar<T> {
  item: T;
  /** Its row in the week, from `0`. */
  lane: number;
  /** The column it starts in, `0` to `6`. */
  column: number;
  /** How many days of this week it covers. */
  span: number;
  /** It began before this week, or goes on after it: leave that side of the bar open. */
  continuesBefore: boolean;
  continuesAfter: boolean;
  approximate: boolean;
}

export interface CalendarDay<T> {
  day: Day;
  /** False for the days of the months around it that fill the first and last week. */
  inMonth: boolean;
  isToday: boolean;
  /** The items of this day with no lane left: the "+n", and what opening it lists. */
  hidden: T[];
}

export interface CalendarWeek<T> {
  /** Seven days, the first on `weekStartsOn`. */
  days: CalendarDay<T>[];
  /** The bars to draw, by lane then column. */
  bars: CalendarBar<T>[];
}

export interface MonthGrid<T> {
  month: Month;
  weeks: CalendarWeek<T>[];
  /** What the grid does not show, to say so beside it. */
  leftOut: {
    /** Items with no `start`. */
    undated: T[];
    /** Items in these weeks that last more than `maxDays`. */
    long: T[];
    /** Items whose dates are no days, or end before they start. */
    invalid: T[];
  };
}

export interface MonthGridOptions<T> {
  /** The month to show, `YYYY-MM`. */
  month: Month;
  /** When an item takes place. Default: its own `start`, `end` and `approximate`. */
  datesOf?: (item: T) => ItemDates;
  /** The first day of a week. Default: `1`, Monday. */
  weekStartsOn?: Weekday;
  /** The day to mark as today. Default: today in the browser's time zone. */
  today?: Day;
  /** How many bars a week shows one above the other. Default: `3`; `Infinity` for all. */
  maxLanes?: number;
  /** Leave out items that last longer than this many days (a season, an open window). Default: none. */
  maxDays?: number;
}

const MS_PER_DAY = 86_400_000;
const DAYS_PER_WEEK = 7;
const DEFAULT_MAX_LANES = 3;

/** The day's number, counted from 1970-01-01, or `undefined` for a string that is no day. */
function dayNumber(day: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return undefined;
  const [year, month, date] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // `Date.UTC` alone reads the years 0 to 99 as 1900 to 1999.
  const at = new Date(0).setUTCFullYear(year, month - 1, date);
  const back = new Date(at);
  return back.getUTCMonth() === month - 1 && back.getUTCDate() === date ? at / MS_PER_DAY : undefined;
}
const numberOrThrow = (day: Day): number => {
  const n = dayNumber(day);
  if (n === undefined) throw new RangeError(`${JSON.stringify(day)} is not a day (YYYY-MM-DD)`);
  return n;
};
const dayAt = (n: number): Day => new Date(n * MS_PER_DAY).toISOString().slice(0, 10);

/** Is this string a day that exists, as `YYYY-MM-DD`? */
export const isDay = (value: unknown): value is Day => typeof value === 'string' && dayNumber(value) !== undefined;

/** The day `count` days after (or, negative, before) `day`. */
export const addDays = (day: Day, count: number): Day => dayAt(numberOrThrow(day) + count);

/** How many days from `from` to `to`: `0` for the same day, negative when `to` is earlier. */
export const daysBetween = (from: Day, to: Day): number => numberOrThrow(to) - numberOrThrow(from);

/** The month `count` months after (or before) `month`. */
export function addMonths(month: Month, count: number): Month {
  const first = new Date(numberOrThrow(`${month}-01`) * MS_PER_DAY);
  first.setUTCMonth(first.getUTCMonth() + count);
  return first.toISOString().slice(0, 7);
}

/** The month a day is in. */
export const monthOf = (day: Day): Month => dayAt(numberOrThrow(day)).slice(0, 7);

/**
 * The day an instant falls on in `timeZone` (default: the browser's). A `YYYY-MM-DD` string is a day
 * already and stays the same in every zone; `undefined` for what is no date.
 */
export function dayOf(value: Date | number | string, timeZone?: string): Day | undefined {
  if (isDay(value)) return value;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return undefined;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  const day = `${part('year').padStart(4, '0')}-${part('month')}-${part('day')}`;
  return isDay(day) ? day : undefined;
}

const labelOf = (day: Day, locale: string | undefined, options: Intl.DateTimeFormatOptions): string =>
  new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' }).format(new Date(numberOrThrow(day) * MS_PER_DAY));

/** The month's name with its year, in `locale` (default: the browser's). */
export const monthLabel = (month: Month, locale?: string): string => labelOf(`${month}-01`, locale, { month: 'long', year: 'numeric' });

/** A day in full, as a screen reader should hear a cell: "Thursday, December 24, 2026". */
export const dayLabel = (day: Day, locale?: string): string => labelOf(day, locale, { dateStyle: 'full' });

/** The seven column headings, from `weekStartsOn`. */
export function weekdayLabels(
  locale?: string,
  { weekStartsOn = 1, style = 'short' }: { weekStartsOn?: Weekday; style?: 'long' | 'short' | 'narrow' } = {},
): string[] {
  const sunday = '2023-01-01';
  return Array.from({ length: DAYS_PER_WEEK }, (_, i) => labelOf(addDays(sunday, weekStartsOn + i), locale, { weekday: style }));
}

/** 1970-01-01 was a Thursday. */
const weekdayOf = (n: number): number => (((n + 4) % DAYS_PER_WEEK) + DAYS_PER_WEEK) % DAYS_PER_WEEK;

/**
 * Lay the items out in the weeks of a month.
 *
 * Within a week, the earliest item takes the highest free lane, and of two that start on the same
 * day the longer one goes first; otherwise the order of `items` holds. A bar that goes on from the
 * week before starts in column 0, so it sits above those that begin later in the week.
 *
 * @example
 * ```typescript
 * const grid = monthGrid(events, { month: '2026-12', datesOf: (e) => ({ start: e.from, end: e.to }) });
 * for (const week of grid.weeks)
 *   for (const bar of week.bars) draw(bar.item, { row: bar.lane, column: bar.column, span: bar.span });
 * ```
 */
export function monthGrid<T>(items: readonly T[], options: MonthGridOptions<T>): MonthGrid<T> {
  const { month, weekStartsOn = 1, today = dayOf(Date.now()), maxLanes = DEFAULT_MAX_LANES, maxDays = Infinity } = options;
  const datesOf = options.datesOf ?? ((item: T) => item as ItemDates);
  if (!(maxLanes >= 0)) throw new RangeError(`maxLanes must be >= 0, got ${maxLanes}`);
  const first = numberOrThrow(`${month}-01`);
  const next = numberOrThrow(`${addMonths(month, 1)}-01`);
  const gridStart = first - ((weekdayOf(first) - weekStartsOn + DAYS_PER_WEEK) % DAYS_PER_WEEK);
  const weekCount = Math.ceil((next - gridStart) / DAYS_PER_WEEK);
  const gridEnd = gridStart + weekCount * DAYS_PER_WEEK - 1;

  const leftOut: MonthGrid<T>['leftOut'] = { undated: [], long: [], invalid: [] };
  const placed: { item: T; start: number; end: number; approximate: boolean }[] = [];
  for (const item of items) {
    const { start, end, approximate = false } = datesOf(item);
    if (start == null || start === '') {
      leftOut.undated.push(item);
      continue;
    }
    const from = dayNumber(start);
    const to = end == null || end === '' ? from : dayNumber(end);
    if (from === undefined || to === undefined || to < from) leftOut.invalid.push(item);
    else if (from > gridEnd || to < gridStart) continue;
    else if (to - from + 1 > maxDays) leftOut.long.push(item);
    else placed.push({ item, start: from, end: to, approximate });
  }
  placed.sort((a, b) => a.start - b.start || b.end - a.end); // a stable sort: ties keep the order of `items`

  const weeks = Array.from({ length: weekCount }, (_, w): CalendarWeek<T> => {
    const weekStart = gridStart + w * DAYS_PER_WEEK;
    const weekEnd = weekStart + DAYS_PER_WEEK - 1;
    const days = Array.from({ length: DAYS_PER_WEEK }, (_, i): CalendarDay<T> => {
      const n = weekStart + i;
      return { day: dayAt(n), inMonth: n >= first && n < next, isToday: dayAt(n) === today, hidden: [] };
    });
    const bars: CalendarBar<T>[] = [];
    /** The last column taken in each lane. */
    const taken: number[] = [];
    for (const { item, start, end, approximate } of placed) {
      if (start > weekEnd || end < weekStart) continue;
      const column = Math.max(start, weekStart) - weekStart;
      const lastColumn = Math.min(end, weekEnd) - weekStart;
      const free = taken.findIndex((last) => last < column);
      const lane = free === -1 ? taken.length : free;
      if (lane >= maxLanes) {
        for (let c = column; c <= lastColumn; c++) days[c]!.hidden.push(item);
        continue;
      }
      taken[lane] = lastColumn;
      bars.push({ item, lane, column, span: lastColumn - column + 1, continuesBefore: start < weekStart, continuesAfter: end > weekEnd, approximate });
    }
    bars.sort((a, b) => a.lane - b.lane || a.column - b.column);
    return { days, bars };
  });
  return { month, weeks, leftOut };
}
