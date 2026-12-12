import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = resolve(dirname(fileURLToPath(import.meta.url)), '../src');

/** Every module reachable from an entry through relative imports, and every bare specifier it meets. */
function reach(entry: string): { files: Set<string>; bare: Set<string> } {
  const files = new Set<string>();
  const bare = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) {
      const spec = match[1]!;
      if (spec.startsWith('.')) visit(resolve(dirname(file), spec.replace(/\.js$/, '.ts')));
      else bare.add(spec);
    }
  };
  visit(entry);
  return { files, bare };
}

describe('@zodal/ui/logic', () => {
  it('reaches no package at all: a page without a bundler or Zod can inline it', () => {
    const { files, bare } = reach(join(src, 'logic.ts'));
    expect([...bare]).toEqual([]);
    const inside = readdirSync(join(src, 'logic')).map(name => join(src, 'logic', name));
    expect([...files].sort()).toEqual([join(src, 'logic.ts'), ...inside].sort());
  });
});
