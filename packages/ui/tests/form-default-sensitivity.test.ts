import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { defineCollection } from '@zodal/core';
import { toFormConfig } from '../src/generators/form-config.js';
import { toOptionsFormConfig } from '../src/generators/options-form-config.js';

describe('a form default and a secret-sounding name', () => {
  const defaults = (shape: z.ZodRawShape) =>
    Object.fromEntries(toFormConfig(defineCollection(z.object({ id: z.string(), ...shape }))).map((f) => [f.name, f.defaultValue]));

  it('is left out, unless the field is marked public', () => {
    const plain = defaults({ privateKeyPath: z.string().default('x'), apiKey: z.string().default('x') });
    expect([plain.privateKeyPath, plain.apiKey]).toEqual([undefined, undefined]);
    const marked = defaults({ privateKeyPath: z.string().default('x').meta({ sensitivity: 'public' }) });
    expect(marked.privateKeyPath).toBe('x');
  });

  it('is left out when the default itself holds a secret-named key, marked public or not (#210)', () => {
    const headers = z.record(z.string(), z.string());
    const got = defaults({
      marked: headers.default({ openaiApiKey: 'x' }).meta({ sensitivity: 'public' }),
      plain: headers.default({ openaiApiKey: 'x' }),
      fine: headers.default({ accept: 'json' }),
      widths: z.record(z.string(), z.number().meta({ sensitivity: 'public' })).default({ key: 120, name: 80 }),
      either: z.union([z.record(z.string(), z.number().meta({ sensitivity: 'public' })), headers]).default({ openaiApiKey: 'x' }),
      methods: z.array(z.enum(['password', 'otp'])).default(['password', 'otp']),
      mode: z.object({ credentials: z.string().meta({ sensitivity: 'public' }) }).default({ credentials: 'include' }),
    });
    expect(got).toMatchObject({ either: undefined, marked: undefined, plain: undefined, fine: { accept: 'json' }, widths: { key: 120, name: 80 }, methods: ['password', 'otp'], mode: { credentials: 'include' } });
  });

  it('the same in an options form, for a group of fields too', () => {
    const fields = toOptionsFormConfig(z.object({
      headers: z.record(z.string(), z.string()).default({ openaiApiKey: 'x' }).meta({ sensitivity: 'public' }),
      auth: z.object({ user: z.string(), password: z.string() }).default({ user: 'u', password: 'p' }),
      retry: z.object({ attempts: z.number() }).default({ attempts: 3 }),
      s3: z.object({ region: z.string(), secretAccessKey: z.string().optional() }).default({ region: 'us-east-1' }),
      named: z.object({ region: z.string() }).default({ region: 'eu' }),
    }), { secretPaths: [['named', 'region']] });
    expect(fields.map((f) => [f.name, f.defaultValue])).toEqual([['headers', undefined], ['auth', undefined], ['retry', { attempts: 3 }], ['s3', { region: 'us-east-1' }], ['named', undefined]]);
  });
});

describe('a default that is one [name, value] pair (#243)', () => {
  const pair = z.tuple([z.string(), z.string()]);
  const field = (schema: z.ZodType) => toFormConfig(defineCollection(z.object({ id: z.string(), h: schema }))).find((x) => x.name === 'h')!;
  it('is left out when its name is a secret one, and the field stays as it is', () => {
    const { defaultValue, ...other } = field(pair.default(['Accept', 'text/html']));
    expect(defaultValue).toEqual(['Accept', 'text/html']);
    expect(field(pair.default(['Authorization', 'Bearer x']))).toEqual(other);
  });
});
