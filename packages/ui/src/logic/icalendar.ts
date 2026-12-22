/**
 * iCalendar export (i2mint/zodal#192): dated items as the text of an `.ics` file (RFC 5545), which
 * calendar apps import. All-day events only, as the items are days with no time.
 *
 * Pure text, no DOM and no dependency: the host makes the download.
 */
import { addDays, placeItem, type Day, type ItemDates } from './calendar.js';

/** What a calendar app shows for an event. */
export interface ICalendarEvent extends ItemDates {
  /**
   * What tells this event from every other, in any calendar: `<record id>@<your domain>`. Kept the same
   * from one export to the next, it lets a calendar app update the event rather than add a second one.
   */
  uid: string;
  /** Its title. */
  summary: string;
  description?: string | null;
  location?: string | null;
  url?: string | null;
}

export interface ICalendarOptions<T> {
  /** The event an item is. */
  eventOf: (item: T) => ICalendarEvent;
  /** Who made the file, as `-//Company//Product//EN`. */
  prodId?: string;
  /** The calendar's name, for the apps that read it. */
  name?: string;
  /** When the file is made. Default: now. */
  stamp?: Date;
}

export interface ICalendarFile<T> {
  /**
   * The file's content: save it as `.ics`, type `text/calendar;charset=utf-8`. With no event in it (every
   * item left out) some apps refuse it: do not offer it then.
   */
  text: string;
  /** Items that are not in it: with no `start`, or whose dates are no days or end before they start. */
  leftOut: { undated: T[]; invalid: T[] };
}

const DEFAULT_PROD_ID = '-//zodal//ui//EN';
const LAST_DAY: Day = '9999-12-31';
/** A line has at most this many bytes of UTF-8; a longer one goes on after a line break and a space. */
const MAX_LINE_BYTES = 75;

const bytesOf = (char: string): number => {
  const code = char.codePointAt(0)!;
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
};
const fold = (line: string): string => {
  let out = '';
  let bytes = 0;
  for (const char of line) {
    const size = bytesOf(char);
    if (bytes + size > MAX_LINE_BYTES) {
      out += '\r\n ';
      bytes = 1;
    }
    out += char;
    bytes += size;
  }
  return out;
};
/** A row that was not checked may hold `false` or `NaN` for "none": not to be written as a word. */
const isAbsent = (value: unknown): boolean => value === undefined || value === null || value === false || value !== value;
/** A text value: a line break in it is written `\n`, and no other control character is allowed. */
const escapeText = (text: unknown): string =>
  String(isAbsent(text) ? '' : text)
    .replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n') // some readers end a line at the last three too
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/[\\;,]/g, '\\$&')
    .replace(/\n/g, '\\n');
/** An address is not escaped as text is: what would end the line, or is no part of an address, is percent-encoded. */
const cleanUrl = (url: unknown): string => String(isAbsent(url) ? '' : url).trim().replace(/[\u0000-\u0020\u007f\u0085\u2028\u2029"<>\\^`{|}]/g, encodeURIComponent);
/** `NAME:value`, or nothing for a value that is absent or empty. */
const line = (name: string, value: string): string[] => (value ? [`${name}:${value}`] : []);
const compact = (day: Day): string => day.replace(/-/g, '');

/**
 * The items as an iCalendar file. An `approximate` one is `TENTATIVE`, and the last day is written
 * as the format wants it, the day after.
 *
 * @example
 * ```typescript
 * const { text, leftOut } = toICalendar(events, {
 *   eventOf: (e) => ({ uid: `${e.id}@example.org`, summary: e.title, start: e.from, end: e.to }),
 * });
 * const file = new Blob([text], { type: 'text/calendar;charset=utf-8' });
 * ```
 */
export function toICalendar<T>(items: readonly T[], { eventOf, prodId = DEFAULT_PROD_ID, name, stamp = new Date() }: ICalendarOptions<T>): ICalendarFile<T> {
  const leftOut: ICalendarFile<T>['leftOut'] = { undated: [], invalid: [] };
  const madeAt = `${stamp.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:${escapeText(prodId)}`, 'CALSCALE:GREGORIAN'];
  if (name) lines.push(`X-WR-CALNAME:${escapeText(name)}`);
  for (const item of items) {
    const event = eventOf(item);
    const of = placeItem(item, () => event);
    if (typeof of === 'string') {
      leftOut[of].push(item);
      continue;
    }
    if (!event.uid) throw new TypeError(`toICalendar: the event ${JSON.stringify(event.summary)} (${of.start}) has no uid`);
    lines.push(
      'BEGIN:VEVENT',
      `UID:${escapeText(event.uid)}`,
      `DTSTAMP:${madeAt}`,
      `DTSTART;VALUE=DATE:${compact(of.start)}`,
      // The end is the day after the last; there is none after the last day of all ("for ever").
      ...(of.end < LAST_DAY ? [`DTEND;VALUE=DATE:${compact(addDays(of.end, 1))}`] : of.start < LAST_DAY ? [`DTEND;VALUE=DATE:${compact(LAST_DAY)}`] : []),
      ...line('SUMMARY', escapeText(event.summary)),
      ...line('DESCRIPTION', escapeText(event.description)),
      ...line('LOCATION', escapeText(event.location)),
      ...line('URL', cleanUrl(event.url)),
      `STATUS:${of.approximate ? 'TENTATIVE' : 'CONFIRMED'}`,
      'TRANSP:TRANSPARENT', // it does not make the day busy
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return { text: lines.map((l) => `${fold(l)}\r\n`).join(''), leftOut };
}
