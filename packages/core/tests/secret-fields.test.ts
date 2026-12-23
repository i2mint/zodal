/** Which fields of a collection are secret, and what is then left out of its defaults. */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCollection, inferFieldAffordances } from '../src/index.js';

const HIDDEN = { readable: false, visible: false, searchable: false, sortable: false, filterable: false, groupable: false };
const secret = (s: z.ZodType) => s.meta({ sensitivity: 'secret' });
const open = (s: z.ZodType) => s.meta({ sensitivity: 'public' });

describe('secret fields of a collection', () => {
  it.each([
    'password', 'secret', 'token', 'apiKey', 'api_key', 'accessKey', 'privateKey', 'hash', 'salt',
    'accessToken', 'refresh_token', 'clientSecret', 'passwordHash', 'databaseUrl', 'supabaseKey',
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
    for (const name of ['key', 'sortKey', 'publicKey', 'nextPageToken', 'maxTokens', 'hasPassword', 'title', 'userId']) {
      const shown = inferFieldAffordances(name, z.string());
      expect(shown.readable, name).not.toBe(false);
      expect(shown.filterable, name).not.toBe(false);
    }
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
  });

  it('explains a hidden field by its name or by its mark', () => {
    const c = defineCollection(z.object({ id: z.string(), refreshToken: z.string(), note: secret(z.string()) }));
    const why = (field: string) => {
      const trace = [c.explain(field)].flat().find((t: any) => t.affordance === 'visible') as any;
      return trace.layers.find((l: any) => l.layer === 'name').reason;
    };
    expect(why('refreshToken')).toContain('refreshToken');
    expect(why('note')).toContain('marked secret');
  });
});
