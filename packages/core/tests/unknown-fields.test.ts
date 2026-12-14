/** `defineCollection` reports a key of `config.fields` that names no field of the schema (zodal#176). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineCollection } from '../src/index.js';

const song = z.object({ id: z.string(), title: z.string(), plays: z.number() });

describe('config.fields keys the schema does not have', () => {
  afterEach(() => vi.restoreAllMocks());

  it('warns by default, naming each key and the closest field, and still defines the collection', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runtime: Record<string, object> = { titel: { sortable: false }, playCount: { filterable: false }, plays: { sortable: false } };
    const c = defineCollection(song, { fields: runtime as never });
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain("'titel' (did you mean 'title'?)");
    expect(message).toContain("'playCount'");
    expect(message).not.toContain("'playCount' (did you mean");
    expect(message).toContain('Fields: id, title, plays');
    expect(c.fieldAffordances.plays.sortable).toBe(false);
    expect(c.fieldAffordances.title.sortable).not.toBe(false);
  });

  it("'throw' refuses the collection; 'ignore' says nothing", () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => defineCollection(song, { fields: { titel: {} } as never, unknownFields: 'throw' })).toThrow(/'titel' \(did you mean 'title'\?\)/);
    defineCollection(song, { fields: { titel: {} } as never, unknownFields: 'ignore' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('a config whose keys all name fields, or no config, says nothing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    defineCollection(song, { fields: { title: { sortable: false } } });
    defineCollection(song);
    expect(warn).not.toHaveBeenCalled();
  });

  it('refuses an unknownFields value it does not know, with or without fields', () => {
    expect(() => defineCollection(song, { fields: { titel: {} } as never, unknownFields: 'strict' as never })).toThrow(/'warn', 'throw' or 'ignore'/);
    expect(() => defineCollection(song, { unknownFields: 'strict' as never })).toThrow(/'warn', 'throw' or 'ignore'/);
  });

  it('warns once per message, however often the collection is defined', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 5; i++) defineCollection(song, { fields: { onlyOnce: {} } as never });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('suggests only a likely typo: a case slip, one unique near name, never a guess for short keys or ties', () => {
    const wide = z.object({ id: z.string(), x: z.string(), y: z.string(), title: z.string(), meta: z.object({ uuid: z.string() }) });
    const message = (key: string) => {
      try {
        defineCollection(wide, { fields: { [key]: {} } as never, unknownFields: 'throw' });
      } catch (e) {
        return (e as Error).message;
      }
      return '';
    };
    expect(message('Title')).toContain("did you mean 'title'");
    expect(message('z')).not.toContain('did you mean');
    expect(message('')).not.toContain('did you mean');
    expect(message('meta.uuid')).toContain("top-level only: set it on the 'meta' field's own schema");
  });

  it('keeps a long warning short, and fast on a large schema', () => {
    const shape = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`field${i}`, z.string()]));
    const big = z.object(shape);
    const fields = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`other${i}`, {}]));
    const start = performance.now();
    let text = '';
    try {
      defineCollection(big, { fields: fields as never, unknownFields: 'throw' });
    } catch (e) {
      text = (e as Error).message;
    }
    expect(performance.now() - start).toBeLessThan(2000);
    expect(text).toContain('and 480 more');
    expect(text.length).toBeLessThan(2000);
  });
});
