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

  it('refuses an unknownFields value it does not know', () => {
    expect(() => defineCollection(song, { fields: { titel: {} } as never, unknownFields: 'strict' as never })).toThrow(/'warn', 'throw' or 'ignore'/);
  });
});
