import { describe, expect, it } from 'vitest';
import {
  addDays,
  addMonths,
  dayLabel,
  dayOf,
  daysBetween,
  isDay,
  monthGrid,
  monthLabel,
  monthOf,
  weekdayLabels,
  type ItemDates,
  type MonthGrid,
  type Weekday,
} from '../src/logic.js';

type Item = ItemDates & { id: string };
const item = (id: string, start?: string | null, end?: string | null, more: Partial<Item> = {}): Item => ({ id, start, end, ...more });
const TODAY = '2026-12-22';
/** Each week's bars as `id lane column+span`, with `<` and `>` where the bar goes on. */
const bars = (grid: MonthGrid<Item>) =>
  grid.weeks.map((w) => w.bars.map((b) => `${b.continuesBefore ? '<' : ''}${b.item.id} ${b.lane} ${b.column}+${b.span}${b.continuesAfter ? '>' : ''}`));

describe('days', () => {
  it('a day is a date that exists', () => {
    expect(['2024-02-29', '2000-02-29', '0050-01-01', '2026-12-31'].every(isDay)).toBe(true);
    expect(['2026-02-29', '1900-02-29', '2026-13-01', '2026-00-10', '2026-1-1', '2026-12-22T10:00', '', null, 5].some(isDay)).toBe(false);
  });

  it('arithmetic crosses months, years, leap days and clock changes', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2024-03-01', -1)).toBe('2024-02-29');
    expect(addDays('2026-03-28', 2)).toBe('2026-03-30'); // clocks change on the 29th in Europe
    expect(daysBetween('2026-12-24', '2026-12-26')).toBe(2);
    expect(daysBetween('2026-12-26', '2026-12-24')).toBe(-2);
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2026-01', -13)).toBe('2024-12');
    expect(monthOf('2026-12-22')).toBe('2026-12');
    expect(() => addDays('2026-02-30', 1)).toThrow(RangeError);
  });

  it('dayOf says which day an instant is in a zone, and keeps a day a day', () => {
    const instant = '2026-12-22T23:30:00Z';
    expect(dayOf(instant, 'UTC')).toBe('2026-12-22');
    expect(dayOf(instant, 'Asia/Tokyo')).toBe('2026-12-23');
    expect(dayOf(new Date(instant), 'America/Los_Angeles')).toBe('2026-12-22');
    expect(dayOf('2026-12-22', 'America/Los_Angeles')).toBe('2026-12-22');
    expect(dayOf('2026-12-22 23:30:00+09:00', 'UTC')).toBe('2026-12-22');
    expect(dayOf('2026-12-22T00:30', 'America/Los_Angeles')).toBe('2026-12-22'); // no zone named: the day it says
    // A zone of hours only (PostgreSQL's), a space before the zone, long fractions, lower case.
    for (const text of ['2026-12-22 01:00:00+09', '2026-12-22T01:00:00 +0900', '2026-12-22 01:00:00.123456 +09:00', '2026-12-21t16:00:00z', '2026-12-21T16:00 Z'])
      expect([dayOf(text, 'UTC'), dayOf(text, 'Asia/Tokyo')], text).toEqual(['2026-12-21', '2026-12-22']);
    const local = new Date(2026, 11, 22, 23, 59);
    expect([dayOf(local), dayOf(local.getTime())]).toEqual(['2026-12-22', '2026-12-22']);
  });

  it('dayOf gives no day for what is no date', () => {
    for (const no of [null, undefined, '', 'soon', '5', 'item 12', '2026-02-30', '2026-04-31T10:00Z', '2026-12-22T99:99Z', '2026-12-22T99:99', '2026-12-22T10:61', '2026-12-22T10:00+99:00', '0000-05-01', NaN, new Date(NaN), new Date(-63_549_403_200_000), 9e15])
      expect(dayOf(no as never, 'UTC'), String(no)).toBeUndefined();
    expect(dayOf(new Date('0044-03-15T00:00Z'), 'UTC')).toBe('0044-03-15');
  });

  it('refuses a day outside the years it can write', () => {
    expect(() => addDays('9999-12-31', 1)).toThrow(/0000 to 9999/);
    expect(() => addMonths('9999-12', 1)).toThrow(/0000 to 9999/);
    expect(monthGrid<Item>([], { month: '9999-11', today: TODAY }).weeks).toHaveLength(5);
  });

  it('labels come from Intl, on the right day', () => {
    expect(monthLabel('2026-12', 'en-US')).toBe('December 2026');
    expect(monthLabel('2026-12', 'fr-FR')).toBe('décembre 2026');
    expect(dayLabel('2026-12-24', 'en-US')).toBe('Thursday, December 24, 2026');
    expect(monthLabel('2026-12', 'fa-IR-u-nu-latn')).toContain('2026'); // the grid's calendar, not the locale's
    expect(weekdayLabels('en-US')).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(weekdayLabels('en-US', { weekStartsOn: 0, style: 'long' })[0]).toBe('Sunday');
  });
});

describe('monthGrid', () => {
  it('whole weeks around the month, today marked', () => {
    const grid = monthGrid<Item>([], { month: '2026-12', today: TODAY });
    expect(grid.weeks).toHaveLength(5);
    expect(grid.weeks[0]!.days[0]).toEqual({ day: '2026-11-30', inMonth: false, isToday: false, hidden: [] });
    expect(grid.weeks[4]!.days[6]!.day).toBe('2027-01-03');
    expect(grid.weeks.flatMap((w) => w.days).filter((d) => d.isToday).map((d) => d.day)).toEqual([TODAY]);
  });

  it('for every month and first weekday: the month once, in order, no spare week', () => {
    for (let month = '2023-01'; month !== '2029-01'; month = addMonths(month, 1))
      for (const weekStartsOn of [0, 1, 2, 3, 4, 5, 6] as Weekday[]) {
        const { weeks } = monthGrid<Item>([], { month, weekStartsOn, today: TODAY });
        const days = weeks.flatMap((w) => w.days);
        expect(new Date(`${days[0]!.day}T00:00Z`).getUTCDay()).toBe(weekStartsOn);
        expect(days.every((d, i) => d.day === addDays(days[0]!.day, i))).toBe(true);
        expect(days.filter((d) => d.inMonth)).toHaveLength(daysBetween(`${month}-01`, `${addMonths(month, 1)}-01`));
        expect(weeks.every((w) => w.days.some((d) => d.inMonth))).toBe(true);
      }
  });

  it('a bar is clipped at the edges of each week, and the end day is included', () => {
    const grid = monthGrid([item('trip', '2026-12-11', '2026-12-22'), item('one', '2026-12-24')], { month: '2026-12', today: TODAY });
    expect(bars(grid)).toEqual([[], ['trip 0 4+3>'], ['<trip 0 0+7>'], ['<trip 0 0+2', 'one 0 3+1'], []]);
  });

  it('a bar that began before the grid or ends after it', () => {
    const grid = monthGrid([item('long', '2026-01-01', '2027-12-31')], { month: '2026-12', today: TODAY });
    expect(bars(grid)).toEqual(Array(5).fill(['<long 0 0+7>']));
  });

  it('lanes: earliest first, then longest, then the given order; a freed lane is used again', () => {
    const grid = monthGrid(
      [item('b', '2026-12-08'), item('c', '2026-12-08'), item('long', '2026-12-08', '2026-12-10'), item('early', '2026-12-07', '2026-12-08'), item('later', '2026-12-09')],
      { month: '2026-12', today: TODAY, maxLanes: Infinity },
    );
    expect(bars(grid)[1]).toEqual(['early 0 0+2', 'later 0 2+1', 'long 1 1+3', 'b 2 1+1', 'c 3 1+1']);
  });

  it('what has no lane left is listed on each day it covers', () => {
    const grid = monthGrid([item('a', '2026-12-08', '2026-12-09'), item('b', '2026-12-08', '2026-12-09'), item('c', '2026-12-08', '2026-12-09'), item('d', '2026-12-09')], {
      month: '2026-12',
      today: TODAY,
      maxLanes: 2,
    });
    expect(bars(grid)[1]).toEqual(['a 0 1+2', 'b 1 1+2']);
    expect(grid.weeks[1]!.days.map((d) => d.hidden.map((i) => i.item.id))).toEqual([[], ['c'], ['c', 'd'], [], [], [], []]);
    expect(grid.weeks[1]!.days[1]!.hidden[0]).toMatchObject({ start: '2026-12-08', end: '2026-12-09', approximate: false });
  });

  it('no two bars overlap, and each day of each item is drawn or listed exactly once', () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 60; round++) {
      const items = Array.from({ length: random(25) }, (_, i) => {
        const start = addDays('2026-11-20', random(50));
        return item(`i${i}`, start, addDays(start, random(4) ? random(4) : random(30)));
      });
      const grid = monthGrid(items, { month: '2026-12', today: TODAY, maxLanes: random(5), weekStartsOn: random(7) as Weekday });
      for (const week of grid.weeks) {
        const cells = new Set<string>();
        const shown = week.days.map((d) => d.hidden.map((i) => i.item.id));
        for (const bar of week.bars)
          for (let c = bar.column; c < bar.column + bar.span; c++) {
            expect(cells.has(`${bar.lane}:${c}`)).toBe(false);
            cells.add(`${bar.lane}:${c}`);
            shown[c]!.push(bar.item.id);
          }
        week.days.forEach((d, c) =>
          expect(shown[c]!.sort()).toEqual(items.filter((i) => i.start! <= d.day && d.day <= i.end!).map((i) => i.id).sort()),
        );
      }
    }
  });

  it('says what it leaves out; an approximate item stays marked', () => {
    const grid = monthGrid(
      [
        item('none'), item('null', null), item('season', '2026-12-01', '2026-12-31'), item('far', '2026-06-01', '2026-08-31'),
        item('backwards', '2026-12-10', '2026-12-09'), item('noDay', '2026-02-30'), item('badEnd', '2026-12-01', 'soon'),
        item('guess', '2026-12-15', null, { approximate: true }),
      ],
      { month: '2026-12', today: TODAY, maxDays: 30 },
    );
    const ids = (list: Item[]) => list.map((i) => i.id);
    expect(ids(grid.leftOut.undated)).toEqual(['none', 'null']);
    expect(ids(grid.leftOut.long.map((l) => l.item))).toEqual(['season']); // `far` is not in these weeks at all
    expect(ids(grid.leftOut.invalid)).toEqual(['backwards', 'noDay', 'badEnd']);
    expect(grid.weeks.flatMap((w) => w.bars)).toMatchObject([{ item: { id: 'guess' }, start: '2026-12-15', end: '2026-12-15', approximate: true }]);
  });

  it('reads the dates through datesOf, and refuses what is no month', () => {
    const grid = monthGrid([{ due: '2026-12-22T23:30:00Z' }], { month: '2026-12', today: TODAY, datesOf: (t) => ({ start: dayOf(t.due, 'Asia/Tokyo') }) });
    expect(grid.weeks[3]!.bars).toMatchObject([{ column: 2, span: 1 }]);
    const generic = <T extends ItemDates>(items: T[]) => monthGrid(items, { month: '2026-12' }); // as a component would
    expect(generic([{ start: '2026-12-01' }]).weeks).toHaveLength(5);
    // @ts-expect-error items with no `start` of their own need `datesOf`
    expect(monthGrid([{ from: '2026-12-01' }], { month: '2026-12' }).leftOut.undated).toHaveLength(1);
    // @ts-expect-error nor is a `Date` a day
    expect(monthGrid([{ start: new Date(0) }], { month: '2026-12' }).leftOut.invalid).toHaveLength(1);
    expect(() => monthGrid([], { month: '2026-13' })).toThrow(RangeError);
    expect(() => monthGrid([], { month: '2026-12', maxLanes: NaN })).toThrow(RangeError);
  });
});
