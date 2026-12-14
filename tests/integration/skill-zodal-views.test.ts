/**
 * The zodal-views skill (`packages/ui/skills/zodal-views`, i2mint/zodal#157) names the pieces an
 * agent should reach for. This keeps it honest: every function, type or constant it cites in code
 * style is exported by a zodal package, is a method of the stores it describes, or is a named
 * piece of another package listed below; every relative link resolves; the skill ships with
 * `@zodal/ui` and is linked for this repository's own sessions.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import * as core from '@zodal/core';
import * as store from '@zodal/store';
import * as ui from '@zodal/ui';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const skillDir = path.join(root, 'packages/ui/skills/zodal-views');
const skill = readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');

/** Pieces of other packages the skill names, by package: checked by their own repositories. */
const ELSEWHERE: Record<string, string[]> = {
  'acture/selection': ['liftToSelection', 'planSelection', 'createSelectionCommands'],
  'undo-toast': ['advise'],
  '@zodal/ui-shadcn': ['SelectAllCheckbox', 'RowCheckbox', 'SelectionBanner', 'ActionBar', 'SelectionBar', 'TrashView', 'ViewSwitcher', 'pickPresentation', 'CHIPS_MAX', 'MENU_MAX'],
  'TanStack Table': ['getRowId'],
  '@zodal/store DataProvider': ['getCapabilities'],
  'the zustand slice': ['fetchData'],
};

/** What the store objects the skill describes carry (methods, selectors, fields). */
function members(): Set<string> {
  const Song = z.object({ id: z.string(), title: z.string() });
  const collection = core.defineCollection(Song);
  const provider = store.createInMemoryProvider<{ id: string; title: string }>([], { idField: 'id' });
  const views = ui.createViewStore(collection, provider as never);
  const list = ui.createCollectionStore(collection);
  const trash = store.withTrash(provider);
  const names = [
    ...Object.keys(views),
    ...Object.keys(list.actions),
    ...Object.keys(list.selectors),
    ...Object.keys(trash),
    ...Object.keys(core.defineCollection(Song).key ?? {}),
    'key',
  ];
  return new Set(names);
}

/** Identifiers the skill writes in code style that look like an API name (camelCase, PascalCase, CONSTANT). */
function citedNames(text: string): string[] {
  const names = new Set<string>();
  for (const [, span] of text.matchAll(/`([^`]+)`/g)) {
    for (const [name] of span.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
      const apiLike = /[a-z][A-Z]/.test(name) || /^[A-Z][a-z]+[A-Z]/.test(name) || /^[A-Z][A-Z0-9_]{2,}$/.test(name);
      if (apiLike) names.add(name);
    }
  }
  return [...names];
}

/** The source of the zodal packages, for option and field names (`idOf`, `countChanged`, `softDelete`). */
function sourceText(): string {
  const read = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? read(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [readFileSync(path.join(dir, e.name), 'utf8')] : [],
    );
  return ['core', 'store', 'ui'].flatMap((p) => read(path.join(root, 'packages', p, 'src'))).join('\n');
}

describe('the zodal-views skill', () => {
  it('names only pieces that exist', () => {
    const exported = new Set([...Object.keys(core), ...Object.keys(store), ...Object.keys(ui)]);
    const own = members();
    const elsewhere = new Set(Object.values(ELSEWHERE).flat());
    const source = sourceText();
    // An option or a field (`idOf`, `countChanged`): declared in the packages' source as a property.
    const declared = (n: string) => new RegExp(`\\b${n}\\??\\s*:`).test(source);
    const unknown = citedNames(skill).filter((n) => !exported.has(n) && !own.has(n) && !elsewhere.has(n) && !declared(n));
    expect(unknown).toEqual([]);
  });

  it('every relative link resolves', () => {
    for (const file of ['SKILL.md', 'references/research-lookup.md']) {
      const text = readFileSync(path.join(skillDir, file), 'utf8');
      for (const [, target] of text.matchAll(/\]\(([^)#]+)\)/g)) {
        if (/^https?:/.test(target)) continue;
        expect(existsSync(path.resolve(path.dirname(path.join(skillDir, file)), target)), `${file} → ${target}`).toBe(true);
      }
    }
  });

  it('ships with @zodal/ui and is linked for this repository', () => {
    const pkg = JSON.parse(readFileSync(path.join(root, 'packages/ui/package.json'), 'utf8'));
    expect(pkg.files).toContain('skills');
    expect(skill).toMatch(/^---\nname: zodal-views\ndescription: /);
    expect(realpathSync(path.join(root, '.claude/skills/zodal-views'))).toBe(realpathSync(skillDir));
  });
});
