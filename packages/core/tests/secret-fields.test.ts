/** Which fields of a collection are secret, and what is then left out of its defaults. */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCollection, inferFieldAffordances, peelZodWrapper } from '../src/index.js';

const HIDDEN = { readable: false, visible: false, searchable: false, sortable: false, filterable: false, groupable: false };
const secret = (s: z.ZodType) => s.meta({ sensitivity: 'secret' });
const open = (s: z.ZodType) => s.meta({ sensitivity: 'public' });

/** A schema that makes a new one each time it is looked into. */
const endless = (): z.ZodType => z.lazy(() => z.union([z.string(), z.array(endless())]));

describe('secret fields of a collection', () => {
  it.each([
    'password', 'secret', 'token', 'apiKey', 'api_key', 'accessKey', 'privateKey', 'hash', 'salt',
    'accessToken', 'refresh_token', 'clientSecret', 'passwordHash', 'databaseUrl', 'supabaseKey', 'keys',
  ])('hides %s, by its name', (name) => {
    expect(inferFieldAffordances(name, z.string())).toMatchObject(HIDDEN);
    expect(inferFieldAffordances(name, z.string().optional())).toMatchObject(HIDDEN);
  });

  it.each(['note', 'email', 'name', 'description', 'status', 'id', 'userId', 'avatar', 'createdAt'])(
    'hides %s when it is marked secret, whatever else its name says',
    (name) => {
      expect(inferFieldAffordances(name, secret(z.string()))).toMatchObject({ ...HIDDEN, summaryField: false });
      expect(inferFieldAffordances(name, secret(z.string()).optional())).toMatchObject(HIDDEN);
    },
  );

  it('neither groups nor sums a secret choice or number', () => {
    expect(inferFieldAffordances('tier', secret(z.enum(['a', 'b'])))).toMatchObject(HIDDEN);
    expect(inferFieldAffordances('salary', secret(z.number()))).toMatchObject({ ...HIDDEN, aggregatable: false });
  });

  it('shows a field that is marked public as it shows any other', () => {
    for (const name of ['hash', 'accessToken', 'projectKey']) {
      const { title: _, ...shown } = inferFieldAffordances(name, open(z.string()));
      expect(shown.readable, name).not.toBe(false);
      expect(shown.filterable, name).not.toBe(false);
    }
  });

  it('leaves ordinary fields alone', () => {
    for (const name of ['key', '_key', 'sortKey', 'publicKey', 'nextPageToken', 'maxTokens', 'hasPassword', 'title', 'userId']) {
      const shown = inferFieldAffordances(name, z.string());
      expect(shown.readable, name).not.toBe(false);
      expect(shown.filterable, name).not.toBe(false);
    }
  });

  it('goes by the name only where the type may hold a secret', () => {
    const isHidden = (name: string, s: z.ZodType) => inferFieldAffordances(name, s).readable === false;
    expect(isHidden('tokens', z.number())).toBe(false);
    expect(isHidden('newTokens', z.int().optional())).toBe(false);
    expect(isHidden('pin', z.boolean())).toBe(false);
    expect(isHidden('auth', z.enum(['oauth', 'none']))).toBe(false);
    expect(isHidden('auth', z.union([z.literal('oauth'), z.literal('none')]))).toBe(false);
    expect(isHidden('auth', z.array(z.enum(['oauth', 'none'])))).toBe(false);
    expect(isHidden('auth', z.union([z.enum(['none']), z.string()]))).toBe(true);
    const looked = z.enum(['a', 'b']).transform((v) => `${v}!`);
    for (const s of [looked, z.array(looked), z.set(looked), z.union([looked, z.literal('c')]), looked.or(z.enum(['c'])).nullable()]) {
      expect(isHidden('password', s)).toBe(true);
    }
    expect(isHidden('tokens', z.string())).toBe(true);
    expect(isHidden('pin', z.number())).toBe(true);
    expect(isHidden('pin', secret(z.boolean()))).toBe(true);
  });

  it('finds the mark wherever the value may come from', () => {
    const marked = z.string().meta({ sensitivity: 'secret' });
    for (const [where, s] of Object.entries({
      preprocess: z.preprocess((v) => v, marked),
      output: z.string().pipe(marked),
      option: z.union([z.number(), marked]),
      items: z.array(marked),
      values: z.record(z.string(), marked),
      tuple: z.tuple([z.number(), marked]),
      lazy: z.lazy(() => marked),
      'after many': z.union([...Array.from({ length: 1200 }, () => z.number()), marked]),
      'after one without end': z.union([endless(), marked]),
    })) {
      expect(inferFieldAffordances('note', s), where).toMatchObject(HIDDEN);
    }
    expect(inferFieldAffordances('note', z.object({ inner: marked })).readable).not.toBe(false);
  });

  it('takes a schema that cannot be read yet, or that has no end', () => {
    let later: z.ZodType | undefined;
    const notYet = z.lazy(() => { if (!later) throw new ReferenceError('not yet'); return later; });
    const schema = z.object({ id: z.string(), child: notYet, byName: z.record(z.string(), notYet), tree: endless() });
    const c = defineCollection(schema);
    expect(c.fieldAffordances.child.readable).not.toBe(false);
    expect(c.fieldAffordances.tree.readable).not.toBe(false);
    later = z.string();
    const row = { id: '1', child: 'a', byName: { b: 'b' }, tree: ['c'] };
    expect(schema.parse(row)).toEqual(row);
  });

  it('takes a schema that is still undefined', () => {
    let later: z.ZodType | undefined;
    const schema = z.object({ id: z.string(), child: z.lazy(() => later as z.ZodType) });
    defineCollection(schema);
    later = z.string();
    expect(schema.parse({ id: '1', child: 'a' })).toEqual({ id: '1', child: 'a' });
  });

  it('asks a lazy schema that throws no more than once at a time', () => {
    let asked = 0;
    const never = z.lazy((): z.ZodType => { asked++; throw new ReferenceError('not yet'); });
    expect(peelZodWrapper(never)).toBeUndefined();
    expect(asked).toBe(1);
    expect(() => peelZodWrapper(never, { lazy: 'strict' })).toThrow('not yet');
  });

  it('asks a lazy schema once for what it is', () => {
    let asked = 0;
    const later = z.lazy(() => { asked++; return z.object({ a: z.string() }); });
    const schema = z.object({ id: z.string(), child: later, others: z.array(later) });
    defineCollection(schema);
    expect(schema.parse({ id: '1', child: { a: 'a' }, others: [] }).child).toEqual({ a: 'a' });
    expect(asked).toBe(1);
  });

  it('says nothing of how to show what is not shown', () => {
    const { detailOnly, truncate } = inferFieldAffordances('file', secret(z.string()));
    expect([detailOnly, truncate]).toEqual([undefined, undefined]);
    expect(inferFieldAffordances('body', secret(z.string())).truncate).toBeUndefined();
  });

  it('lets an explicit annotation or a field config win', () => {
    expect(inferFieldAffordances('accessToken', z.string().meta({ visible: true })).visible).toBe(true);
    const c = defineCollection(z.object({ id: z.string(), clientSecret: z.string() }), { fields: { clientSecret: { visible: true } } });
    expect(c.fieldAffordances.clientSecret).toMatchObject({ visible: true, searchable: false });
  });

  it('never takes a secret for the label of a record', () => {
    const labelOf = (shape: z.ZodRawShape) => defineCollection(z.object({ id: z.string(), ...shape })).labelField;
    expect(labelOf({ accessToken: z.string(), body: z.string() })).toBe('body');
    expect(labelOf({ name: secret(z.string()), city: z.string() })).toBe('city');
    expect(labelOf({ name: secret(z.string()) })).toBe('id');
    const label = (shape: z.ZodRawShape, idField: string) => defineCollection(z.object(shape), { idField }).labelField;
    expect(label({ token: z.string(), userId: z.string(), createdAt: z.date() }, 'userId')).toBe('userId');
    expect(label({ accessToken: z.string(), expiresAt: z.date() }, 'accessToken')).toBe('expiresAt');
    expect(label({ accessToken: z.string() }, 'accessToken')).toBe('accessToken');
  });

  it('explains a hidden field by its name or by its mark', () => {
    const c = defineCollection(z.object({ id: z.string(), refreshToken: z.string(), note: secret(z.string()), email: secret(z.string()) }));
    const why = (field: string, affordance = 'visible') => {
      const trace = [c.explain(field)].flat().find((t: any) => t.affordance === affordance) as any;
      return trace.layers.find((l: any) => l.layer === 'name').reason;
    };
    expect(why('refreshToken')).toContain('refreshToken');
    expect(why('note')).toContain('marked secret');
    expect(why('email', 'editWidget')).not.toContain('marked secret');
  });
});
