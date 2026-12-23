import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { defineCollection } from '@zodal/core';
import { rankViews, toViewConfig, isItemViewMode, offeredView, VIEW_FIT } from '../src/index.js';

const Task = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(['todo', 'doing', 'done']),
  owner: z.string(),
});
const Photo = z.object({ id: z.string(), name: z.string(), thumbnail: z.string(), owner: z.string() });
const Note = z.object({ id: z.string(), title: z.string(), body: z.string() });

const views = (rows: { view: string }[]) => rows.map((r) => r.view);
const row = (rows: ReturnType<typeof rankViews>, view: string) => rows.find((r) => r.view === view)!;

describe('rankViews', () => {
  it('ranks a kanban first when a groupable field has a closed vocabulary, and says why', () => {
    const tasks = defineCollection(Task, { affordances: { groupBy: { defaultField: 'status' } } } as never);
    const ranked = rankViews(tasks);
    expect(ranked[0]).toMatchObject({ view: 'kanban', applicable: true, score: VIEW_FIT.strong, gaps: [] });
    expect(ranked[0].reasons[0]).toContain("'status'");
    expect(row(ranked, 'grid').gaps.map((g) => g.code)).toEqual(['imageField']);
    expect(views(ranked.filter((r) => !r.applicable))).toEqual(['calendar']); // no date field
  });

  it('suggests the groupBy a kanban needs when none is declared, usable with toViewConfig', () => {
    const tasks = defineCollection(Task);
    const kanban = row(rankViews(tasks), 'kanban');
    expect(kanban).toMatchObject({ applicable: true, options: { groupBy: 'status' } });
    expect(() => toViewConfig(tasks, 'kanban')).toThrow();
    expect(toViewConfig(tasks, 'kanban', kanban.options).group?.field).toBe('status');
  });

  it('blocks a kanban with no closed vocabulary, with a reason a person can read', () => {
    const ranked = rankViews(defineCollection(Note));
    const kanban = row(ranked, 'kanban');
    expect(kanban.applicable).toBe(false);
    expect(kanban.gaps).toEqual([expect.objectContaining({ code: 'groupField', blocking: true })]);
    expect(views(ranked.slice(-2))).toEqual(['kanban', 'calendar']); // both blocked
  });

  it('degrades, not blocks, a kanban over an open vocabulary', () => {
    const tasks = defineCollection(Task, { affordances: { groupBy: { defaultField: 'owner' } } } as never);
    const kanban = row(rankViews(tasks), 'kanban');
    expect(kanban).toMatchObject({ applicable: true, score: VIEW_FIT.good });
    expect(kanban.gaps.map((g) => g.code)).toContain('closedVocabulary');
  });

  it('prefers a grid when there is a picture field', () => {
    const ranked = rankViews(defineCollection(Photo));
    expect(ranked[0]).toMatchObject({ view: 'grid', applicable: true });
    expect(ranked[0].reasons[0]).toContain("'thumbnail'");
  });

  it('marks declared views and breaks ties toward them', () => {
    const notes = defineCollection(Note, { affordances: { views: ['grid'] } } as never);
    const ranked = rankViews(notes);
    expect(ranked.filter((r) => r.declared).map((r) => r.view)).toEqual(['grid']);
    // A text-only grid ties with the table (both fallbacks): being declared puts the grid first.
    // Both follow the list, which has a label; the blocked kanban and calendar come last.
    expect(views(ranked)).toEqual(['list', 'grid', 'table', 'kanban', 'calendar']);
  });

  it('takes testers by injection: override one, add or drop views', () => {
    const notes = defineCollection(Note);
    const ranked = rankViews(notes, {
      testers: { table: () => ({ score: 10, reasons: ['house rule'], gaps: [] }), kanban: undefined, calendar: undefined },
    });
    expect(views(ranked)).toEqual(['table', 'list', 'grid']);
    for (const { view, options } of ranked) if (isItemViewMode(view)) expect(() => toViewConfig(notes, view, options)).not.toThrow();
  });

  it('turns a bad groupBy declaration into a blocking gap instead of throwing', () => {
    const tasks = defineCollection(Task, { affordances: { groupBy: { defaultField: 'stauts' } } } as never);
    const kanban = row(rankViews(tasks), 'kanban');
    expect(kanban.applicable).toBe(false);
    expect(kanban.gaps[0]).toMatchObject({ code: 'groupField', blocking: true });
    expect(kanban.gaps[0].reason).toContain('stauts');
  });

  it('degrades a declared group field that is not groupable', () => {
    const tasks = defineCollection(Task, { affordances: { groupBy: { defaultField: 'title' } } } as never);
    const kanban = row(rankViews(tasks), 'kanban');
    expect(kanban.applicable).toBe(true);
    expect(kanban.gaps.map((g) => g.code)).toContain('groupable');
  });

  it('offers a yes / no board over a groupable boolean, degraded', () => {
    const todos = defineCollection(z.object({ id: z.string(), title: z.string(), done: z.boolean() }));
    const kanban = row(rankViews(todos), 'kanban');
    expect(kanban).toMatchObject({ applicable: true, score: VIEW_FIT.fallback, options: { groupBy: 'done' } });
    expect(kanban.gaps.map((g) => g.code)).toEqual(['closedVocabulary']);
  });

  it('marks as declared what availableViews offers: the default table when nothing else is', () => {
    expect(rankViews(defineCollection(Note)).filter((r) => r.declared).map((r) => r.view)).toEqual(['table']);
  });

  it('merges partial testers over the defaults', () => {
    const ranked = rankViews(defineCollection(Note), { testers: { table: () => ({ score: 10, reasons: [], gaps: [] }) } });
    expect(views(ranked)).toEqual(['table', 'list', 'grid', 'kanban', 'calendar']);
  });

  describe('a calendar (#192)', () => {
    const base = { id: z.string(), title: z.string() };
    const calendar = (shape: z.ZodRawShape, affordances: object = {}) => {
      const collection = defineCollection(z.object({ ...base, ...shape }), { affordances } as never);
      return { collection, found: row(rankViews(collection), 'calendar') };
    };

    it('is suggested for the date fields it finds, usable with toViewConfig', () => {
      const day = z.iso.date();
      const cases: [z.ZodRawShape, object][] = [
        [{ startsOn: day, endsOn: day.optional() }, { start: 'startsOn', end: 'endsOn' }],
        [{ until: z.date(), from: z.date() }, { start: 'from', end: 'until' }],
        [{ endedAt: day, startedAt: day }, { start: 'startedAt', end: 'endedAt' }],
        [{ registrationStart: day, registrationEndsOn: day, startsOn: day, endDate: day }, { start: 'startsOn', end: 'endDate' }],
        [{ registrationStart: day, registrationEndsOn: day, startsOn: day }, { start: 'startsOn' }],
        [{ registrationStart: day, eventEnd: day, eventStart: day }, { start: 'eventStart', end: 'eventEnd' }],
        [{ completedAt: day, startDate: day, endDate: day }, { start: 'startDate', end: 'endDate' }],
        [{ completedAt: day, startedAt: day }, { start: 'startedAt', end: 'completedAt' }],
        [{ startedAt: day, finishedAt: day }, { start: 'startedAt', end: 'finishedAt' }],
        [{ UTCEndTime: day, UTCStart: day }, { start: 'UTCStart', end: 'UTCEndTime' }],
        [{ registrationStart: day, startsOn: day, endDate: day }, { start: 'startsOn', end: 'endDate' }],
        [{ registrationEnd: day, startsOn: day }, { start: 'startsOn' }],
        [{ end1: day, start1: day }, { start: 'start1', end: 'end1' }],
        [{ enddate: day, startdate: day }, { start: 'startdate', end: 'enddate' }],
        [{ 'end-date': day, 'start-date': day }, { start: 'start-date', end: 'end-date' }],
        [{ startsOn: z.iso.date().or(z.iso.datetime()).or(z.date()) }, { start: 'startsOn' }],
        [{ registrationStart: day, registrationEnd: day, start_datetime: day }, { start: 'start_datetime' }],
        [{ start: z.union([z.iso.date(), z.iso.datetime(), z.null()]) }, { start: 'start' }],
      ];
      for (const [shape, dates] of cases) {
        const { collection, found } = calendar(shape);
        expect(found).toMatchObject({ applicable: true, score: VIEW_FIT.good, options: { dates } });
        expect(found.options).toEqual({ dates });
        expect(() => toViewConfig(collection, 'calendar')).toThrow(/needs a date field/);
        expect(toViewConfig(collection, 'calendar', found.options).dates).toMatchObject(dates);
      }
    });

    it('is a fallback over a date that may mean something else', () => {
      const day = z.iso.date();
      const shapes: z.ZodRawShape[] = [{ createdAt: z.date(), dueDate: z.iso.datetime() }, { endDate: day, addedAt: day, creationDate: day, lastLoginAt: day, lastUpdate: day, modificationDate: day, completedAt: day, dueDate: day }];
      for (const shape of shapes) {
        const { found } = calendar(shape);
        expect(found).toMatchObject({ applicable: true, score: VIEW_FIT.fallback, gaps: [{ code: 'dateField', blocking: false }] });
        expect(found.options).toEqual({ dates: { start: 'dueDate' } });
      }
      expect(calendar({ trashedOn: day, day }, { trash: { field: 'trashedOn' } }).found.options).toEqual({ dates: { start: 'day' } });
      expect(calendar({ trialStart: day }).found).toMatchObject({ score: VIEW_FIT.fallback, options: { dates: { start: 'trialStart' } } });
      const unreadable = defineCollection(z.object({ ...base, day }), { fields: { day: { readable: false } } } as never);
      expect(row(rankViews(unreadable), 'calendar').applicable).toBe(false);
    });

    it('is blocked with no date to place items by, and when the declaration is wrong', () => {
      expect(calendar({ createdAt: z.date(), note: z.string() }).found).toMatchObject({ applicable: false, gaps: [{ code: 'dateField', blocking: true }] });
      const itself: z.ZodType = z.lazy(() => z.union([z.date(), itself]));
      for (const startsOn of [z.union([z.null(), z.undefined()]), itself, z.union([z.date(), z.number()])]) expect(calendar({ startsOn }).found.applicable).toBe(false);
      const { found } = calendar({ day: z.iso.date() }, { calendar: { start: 'dya' } });
      expect(found.applicable).toBe(false);
      expect(found.gaps[0].reason).toContain("'dya' is not a field");
    });

    it('is a strong fit when declared', () => {
      expect(calendar({ day: z.string() }, { calendar: { start: 'day' } }).found).toMatchObject({ applicable: true, score: VIEW_FIT.strong, gaps: [] });
    });
  });
});

describe('a view that cannot be drawn is not offered (#244)', () => {
  it('a groupBy that names no field: a list, a grid and a kanban say so, as toViewConfig does', () => {
    const tasks = defineCollection(Task, { affordances: { groupBy: { defaultField: 'gone' } } } as never);
    const ranked = rankViews(tasks);
    for (const view of ['list', 'grid', 'kanban'] as const) {
      expect(() => toViewConfig(tasks, view)).toThrow(/gone/);
      expect(row(ranked, view)).toMatchObject({ applicable: false, score: VIEW_FIT.none, gaps: [{ code: 'groupField', blocking: true, reason: expect.stringContaining('gone') }] });
    }
    expect(ranked[0]!.view).toBe('table');
  });

  it('offeredView: the stored one when it is offered, else the one the collection opens on', () => {
    const tasks = defineCollection(Task, { affordances: { views: ['list', 'grid'], defaultView: 'grid' } } as never);
    expect(['list', 'grid', 'calendar', 'toString', undefined, null].map((mode) => offeredView(tasks, mode))).toEqual(['list', 'grid', 'grid', 'grid', 'grid', 'grid']);
    expect(offeredView(defineCollection(Task), 'calendar')).toBe('table');
  });
});
