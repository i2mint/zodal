/**
 * Calendar logic (i2mint/zodal#192): dated items laid out in the week rows of a month, or grouped as an agenda.
 *
 * `monthGrid(items, { month, datesOf })` places each item in the weeks it touches, as a bar with a
 * lane (its row in the week), clipped at the week's edges, and says what is not drawn: bars past
 * `maxLanes` (per day, for a "+n"), and items with no day, longer than `maxDays`, or with dates that
 * cannot be read. `agenda(items, { datesOf })` groups the same items as a list: what is over, what is on
 * today, then month by month. Pure data for any renderer: no DOM, no date library, no dependency.
 *
 * A day is a `YYYY-MM-DD` string and a month a `YYYY-MM` string, with no time and no zone, so nothing
 * shifts by a day. Ends are inclusive: `{ start: '2026-12-24', end: '2026-12-26' }` is three days.
 * Years go from 0000 to 9999. Arithmetic goes through `Date.UTC`, wording through
 * `Intl.DateTimeFormat`, in the Gregorian calendar the grid is drawn in. For an instant (a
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

/** An item and the days it covers, as they were read. */
export interface PlacedItem<T> {
  item: T;
  start: Day;
  /** Its last day, inclusive. */
  end: Day;
  approximate: boolean;
}

/** One item in one week row. It has one bar in each week it touches: the item and the week make a stable key. */
export interface CalendarBar<T> extends PlacedItem<T> {
  /** Its row in the week, from `0`. */
  lane: number;
  /** The column it starts in, `0` to `6`. */
  column: number;
  /** How many days of this week it covers. */
  span: number;
  /** It began before this week, or goes on after it: leave that side of the bar open. */
  continuesBefore: boolean;
  continuesAfter: boolean;
}

export interface CalendarDay<T> {
  day: Day;
  /** False for the days of the months around it that fill the first and last week. */
  inMonth: boolean;
  isToday: boolean;
  /** The items of this day with no lane left: the "+n", and what opening it lists. */
  hidden: PlacedItem<T>[];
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
    /** Of all the items, those with no `start`. */
    undated: T[];
    /** Of the items in these weeks, those that last more than `maxDays`. */
    long: PlacedItem<T>[];
    /** Of all the items, those whose dates are no days, or end before they start. */
    invalid: T[];
  };
}

export interface MonthGridOptions<T> extends MonthGridSettings {
  /** When an item takes place. Needed unless the items themselves have `start`, `end` and `approximate`. */
  datesOf: (item: T) => ItemDates;
}

export interface MonthGridSettings {
  /** The month to show, `YYYY-MM`. */
  month: Month;
  /** The first day of a week. Default: `1`, Monday. */
  weekStartsOn?: Weekday;
  /** The day to mark as today. Default: today in the browser's time zone. */
  today?: Day;
  /**
   * How many bars a week shows one above the other. Default: `3`; `Infinity` for all. One more never
   * moves those before it: to show the last item rather than a "+1", lay out again with one more.
   */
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
const dayAt = (n: number): Day => {
  const iso = new Date(n * MS_PER_DAY).toISOString();
  if (iso.length !== '0000-01-01T00:00:00.000Z'.length) throw new RangeError('a day outside the years 0000 to 9999');
  return iso.slice(0, 10);
};
/** The first day of the month `count` months from the one that starts on day number `first`. */
const shiftMonth = (first: number, count: number): number => {
  const at = new Date(first * MS_PER_DAY);
  return at.setUTCMonth(at.getUTCMonth() + count) / MS_PER_DAY;
};

/** Is this a day that exists, as `YYYY-MM-DD`? */
export const isDay = (value: unknown): boolean => typeof value === 'string' && dayNumber(value) !== undefined;

/** The day `count` days after (or, negative, before) `day`. */
export const addDays = (day: Day, count: number): Day => dayAt(numberOrThrow(day) + count);

/** How many days from `from` to `to`: `0` for the same day, negative when `to` is earlier. */
export const daysBetween = (from: Day, to: Day): number => numberOrThrow(to) - numberOrThrow(from);

/** The month `count` months after (or before) `month`. */
export const addMonths = (month: Month, count: number): Month => dayAt(shiftMonth(numberOrThrow(`${month}-01`), count)).slice(0, 7);

/** The month a day is in. */
export const monthOf = (day: Day): Month => dayAt(numberOrThrow(day)).slice(0, 7);

/** Making a formatter takes far longer than using it. */
const zoneFormats = new Map<string, Intl.DateTimeFormat>();
const zoneFormat = (timeZone: string): Intl.DateTimeFormat => {
  let format = zoneFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone, calendar: 'gregory', numberingSystem: 'latn', era: 'short', year: 'numeric', month: '2-digit', day: '2-digit' });
    zoneFormats.set(timeZone, format);
  }
  return format;
};

/** The day, the time to the second, and the zone when one is named (`Z`, `+09:00`, `+0900`, `+09`). */
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ]((?:[01]\d|2[0-3]):[0-5]\d)(:[0-5]\d)?(?:[.,]\d+)?\s*(?:(Z)|([+-]\d{2}):?(\d{2})?)?$/i;

/**
 * The day an instant falls on in `timeZone` (default: the browser's). A string is an ISO day, or an
 * ISO date and time; one that names no zone is on the day it says, in every zone. `undefined` for
 * anything else: nothing, a day that does not exist, a text, a year before 1 or after 9999.
 */
export function dayOf(value: Date | number | string | null | undefined, timeZone?: string): Day | undefined {
  if (value === null || value === undefined) return undefined;
  let instant: Date | number | string = value;
  if (typeof value === 'string') {
    const [, day = value, time, seconds = ':00', utc, hours, minutes = '00'] = DATE_TIME.exec(value) ?? [];
    if (!isDay(day) || day < '0001') return undefined;
    if (!utc && !hours) return day;
    instant = `${day}T${time}${seconds}${utc ? 'Z' : `${hours}:${minutes}`}`; // the one form every engine reads
  }
  const at = new Date(instant);
  if (Number.isNaN(at.getTime())) return undefined;
  let [year, month, date] = [at.getFullYear(), at.getMonth() + 1, at.getDate()];
  if (timeZone !== undefined) {
    const parts = zoneFormat(timeZone).formatToParts(at);
    const part = (type: string) => parts.find((p) => p.type === type)!.value;
    [year, month, date] = [part('era').startsWith('B') ? 0 : Number(part('year')), Number(part('month')), Number(part('day'))];
  }
  if (year < 1 || year > 9999) return undefined;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(date).padStart(2, '0')}`;
}

/** In the Gregorian calendar, whatever the locale's own: the month and the numbers in the grid are. */
const labelOf = (day: Day, locale: string | undefined, options: Intl.DateTimeFormatOptions): string =>
  new Intl.DateTimeFormat(locale, { ...options, calendar: 'gregory', timeZone: 'UTC' }).format(new Date(numberOrThrow(day) * MS_PER_DAY));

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

/** Which fields of an item say when it takes place. */
export interface DateFields {
  /** The field with its first day. */
  start: string;
  /** The field with its last day, inclusive. */
  end?: string | null;
  /** A field that is `true` when the days are a guess. */
  approximate?: string | null;
}

/**
 * A `datesOf` that reads fields of the item: `datesFrom(toViewConfig(events, 'calendar').dates)`.
 * A `Date`, a timestamp or an ISO date-time counts as the day it falls on in `timeZone` (default: the
 * browser's). `false` is no date, like `null`; any other value that is none is given as text, so that the
 * item is listed as invalid.
 *
 * A `Date` made from a day alone (`new Date('2026-12-24')`, or a driver's `DATE` column) is midnight
 * UTC, which is the day before in the Americas: pass `'UTC'` for such a field.
 */
export function datesFrom(fields: DateFields, { timeZone }: { timeZone?: string } = {}): (item: unknown) => ItemDates {
  const read = (item: unknown, field: string | null | undefined): Day | null => {
    const value = field ? (item as Record<string, unknown> | null | undefined)?.[field] : undefined;
    if (value === undefined || value === null || value === '' || value === false) return null;
    if (value instanceof Date || typeof value === 'number' || typeof value === 'string') return dayOf(value, timeZone) ?? String(value);
    return Object.prototype.toString.call(value); // never a day: `String(['2026-12-24'])` would be one
  };
  return (item) => ({
    start: read(item, fields.start),
    end: read(item, fields.end),
    approximate: fields.approximate ? (item as Record<string, unknown> | null | undefined)?.[fields.approximate] === true : false,
  });
}

/** An item's days as they were read, or why it has none. */
export function placeItem<T>(item: T, datesOf: (item: T) => ItemDates): PlacedItem<T> | 'undated' | 'invalid' {
  const { start, end, approximate = false } = datesOf(item);
  if (start == null || start === '') return 'undated';
  const last = end == null || end === '' ? start : end;
  return isDay(start) && isDay(last) && last >= start ? { item, start, end: last, approximate } : 'invalid';
}
const ownDates = (item: unknown): ItemDates => item as ItemDates;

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
export function monthGrid<T extends ItemDates>(items: readonly T[], options: MonthGridSettings & Partial<MonthGridOptions<T>>): MonthGrid<T>;
export function monthGrid<T>(items: readonly T[], options: MonthGridOptions<T>): MonthGrid<T>;
export function monthGrid<T>(items: readonly T[], options: MonthGridSettings & Partial<MonthGridOptions<T>>): MonthGrid<T> {
  const { month, weekStartsOn = 1, today = dayOf(Date.now()), maxLanes = DEFAULT_MAX_LANES, maxDays = Infinity } = options;
  const datesOf = options.datesOf ?? ownDates;
  if (!(maxLanes >= 0)) throw new RangeError(`maxLanes must be >= 0, got ${maxLanes}`);
  const first = numberOrThrow(`${month}-01`);
  const next = shiftMonth(first, 1);
  const gridStart = first - ((weekdayOf(first) - weekStartsOn + DAYS_PER_WEEK) % DAYS_PER_WEEK);
  const weekCount = Math.ceil((next - gridStart) / DAYS_PER_WEEK);
  const gridEnd = gridStart + weekCount * DAYS_PER_WEEK - 1;

  const leftOut: MonthGrid<T>['leftOut'] = { undated: [], long: [], invalid: [] };
  const placed: { of: PlacedItem<T>; start: number; end: number }[] = [];
  for (const item of items) {
    const of = placeItem(item, datesOf);
    if (typeof of === 'string') {
      leftOut[of].push(item);
      continue;
    }
    const [from, to] = [numberOrThrow(of.start), numberOrThrow(of.end)];
    if (from > gridEnd || to < gridStart) continue;
    if (to - from + 1 > maxDays) leftOut.long.push(of);
    else placed.push({ of, start: from, end: to });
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
    for (const { of, start, end } of placed) {
      if (start > weekEnd || end < weekStart) continue;
      const column = Math.max(start, weekStart) - weekStart;
      const lastColumn = Math.min(end, weekEnd) - weekStart;
      const free = taken.findIndex((last) => last < column);
      const lane = free === -1 ? taken.length : free;
      if (lane >= maxLanes) {
        for (let c = column; c <= lastColumn; c++) days[c]!.hidden.push(of);
        continue;
      }
      taken[lane] = lastColumn;
      bars.push({ ...of, lane, column, span: lastColumn - column + 1, continuesBefore: start < weekStart, continuesAfter: end > weekEnd });
    }
    bars.sort((a, b) => a.lane - b.lane || a.column - b.column);
    return { days, bars };
  });
  return { month, weeks, leftOut };
}

export interface AgendaSettings {
  /** The day the list is read on. Default: today in the browser's time zone. */
  today?: Day;
  /** What is on today and lasts longer than this many days (a season, an open window) goes in `longNow`. Default: none. */
  maxDays?: number;
}

export interface AgendaOptions<T> extends AgendaSettings {
  /** When an item takes place. Needed unless the items themselves have `start`, `end` and `approximate`. */
  datesOf: (item: T) => ItemDates;
}

/** The items as a list to read from today on. Every item is in exactly one place. */
export interface Agenda<T> {
  today: Day;
  /** Over before today, the latest to end first: show it folded. */
  earlier: PlacedItem<T>[];
  /** On today, the first to end first. */
  now: PlacedItem<T>[];
  /** On today, but longer than `maxDays`, the first to end first: show it folded. */
  longNow: PlacedItem<T>[];
  /** Still to come, by the month each begins in. Only months that have one. */
  months: { month: Month; items: PlacedItem<T>[] }[];
  /** Items with no `start`, and those whose dates are no days or end before they start. */
  leftOut: { undated: T[]; invalid: T[] };
}

/**
 * Group the items as an agenda: earlier, on now, then by month. Items that tie keep the order of `items`.
 *
 * @example
 * ```typescript
 * const list = agenda(events, { datesOf: (e) => ({ start: e.from, end: e.to }), maxDays: 60 });
 * for (const { month, items } of list.months) section(monthLabel(month), items);
 * ```
 */
export function agenda<T extends ItemDates>(items: readonly T[], options?: AgendaSettings & Partial<AgendaOptions<T>>): Agenda<T>;
export function agenda<T>(items: readonly T[], options: AgendaOptions<T>): Agenda<T>;
export function agenda<T>(items: readonly T[], options: AgendaSettings & Partial<AgendaOptions<T>> = {}): Agenda<T> {
  const { today = dayOf(Date.now())!, maxDays = Infinity, datesOf = ownDates } = options;
  numberOrThrow(today);
  const list: Agenda<T> = { today, earlier: [], now: [], longNow: [], months: [], leftOut: { undated: [], invalid: [] } };
  const coming: PlacedItem<T>[] = [];
  for (const item of items) {
    const of = placeItem(item, datesOf);
    if (typeof of === 'string') list.leftOut[of].push(item);
    else if (of.end < today) list.earlier.push(of);
    else if (of.start > today) coming.push(of);
    else (daysBetween(of.start, of.end) + 1 > maxDays ? list.longNow : list.now).push(of);
  }
  // Days of this form sort as text does.
  const order = (a: Day, b: Day) => (a < b ? -1 : a > b ? 1 : 0);
  list.earlier.sort((a, b) => order(b.end, a.end) || order(b.start, a.start));
  for (const on of [list.now, list.longNow]) on.sort((a, b) => order(a.end, b.end) || order(a.start, b.start));
  coming.sort((a, b) => order(a.start, b.start) || order(a.end, b.end));
  for (const of of coming) {
    const month = monthOf(of.start);
    const last = list.months[list.months.length - 1];
    if (last?.month === month) last.items.push(of);
    else list.months.push({ month, items: [of] });
  }
  return list;
}
