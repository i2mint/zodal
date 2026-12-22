import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { defineCollection } from '@zodal/core';
import { toFormConfig } from '../src/generators/form-config.js';

describe('a form default and a secret-sounding name', () => {
  const defaults = (shape: z.ZodRawShape) =>
    Object.fromEntries(toFormConfig(defineCollection(z.object({ id: z.string(), ...shape }))).map((f) => [f.name, f.defaultValue]));

  it('is left out, unless the field is marked public', () => {
    const plain = defaults({ privateKeyPath: z.string().default('x'), apiKey: z.string().default('x') });
    expect([plain.privateKeyPath, plain.apiKey]).toEqual([undefined, undefined]);
    const marked = defaults({ privateKeyPath: z.string().default('x').meta({ sensitivity: 'public' }) });
    expect(marked.privateKeyPath).toBe('x');
  });
});
