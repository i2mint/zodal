/**
 * The zodal-views skill (`packages/ui/skills/zodal-views`, i2mint/zodal#157) names the pieces an
 * agent should reach for. This keeps it honest: every word it writes in code style (outside its
 * code blocks) is exported by a zodal package, is a member of the stores it describes, is a
 * property of the named zodal interface it belongs to, is a named piece of another package listed
 * below, or is a plain value word (`'query'`, `ids`); every relative link resolves; the skill ships
 * with `@zodal/ui` and is linked for this repository's own sessions.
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
  'acture/selection': ['liftToSelection', 'planSelection', 'createSelectionCommands', 'policy', 'resolve', 'verb'],
  'undo-toast': ['advise', 'offerUndo', 'unseen'],
  '@zodal/ui-shadcn': ['SelectAllCheckbox', 'RowCheckbox', 'SelectionBanner', 'ActionBar', 'SelectionBar', 'TrashView', 'ViewSwitcher', 'pickPresentation', 'CHIPS_MAX', 'MENU_MAX'],
  'TanStack Table': ['getRowId'],
  'zodal-dials (not yet: i2mint/zodal-dials#52)': ['combine'],
};

/** Options and fields the skill names, by the zodal interface that declares them (checked in its body). */
const PROPERTIES: Record<string, string[]> = {
  ResolveIdsOptions: ['idOf'],
  ResolveItemsOptions: ['idField'],
  ResolvedSelectionItems: ['missing'],
  ResolvedSelectionIds: ['countChanged', 'matched', 'ids'],
  ProviderCapabilities: ['softDelete'],
  DataProvider: ['getCapabilities', 'getOne', 'create'],
  CollectionAffordances: ['filterPresets', 'trash'],
  CollectionState: ['rowSelection', 'itemsAnswer'],
  SelectionState: ['selection'],
  BoundCollectionActions: ['fetchData', 'flushMutations'],
  ViewStoreState: ['modified', 'unreadable'],
  ViewStoreOptions: ['onInvalid'],
  RemovedView: ['rebased'],
  UnreadableView: ['showable', 'missingBase'],
  SelectionSchema: ['expectedCount'],
  ViewStateSchema: ['savedViews'],
};

/** Words in code style that are values or type words, not API names. */
const VALUE_WORDS = new Set([
  'query', 'ids', 'kind', 'some', 'manual', 'sort', 'rule', 'pinned', 'excluded', 'limit', 'keys', 'membership', 'ordering', 'presentation', 'mode',
  'include', 'exclude', 'destructive', 'filter', 'variant', 'scope', 'true', 'false', 'null', 'items', 'rows', 'total', 'name',
  'view', 'views', 'key', 'id', 'collection', 'provider', 'selection', 'fields', 'affordances', 'state', 'list', 'viewState', 'store', 'item', 'filterA', 'filterB', 'in',
]);

/** What the store objects the skill describes carry (methods, selectors, fields). */
function members(): Set<string> {
  const Song = z.object({ id: z.string(), title: z.string() });
  const collection = core.defineCollection(Song);
  const provider = store.createInMemoryProvider<{ id: string; title: string }>([], { idField: 'id' });
  const views = ui.createViewStore(collection, provider as never);
  const list = ui.createCollectionStore(collection);
  const trash = store.withTrash(provider);
  return new Set([...Object.keys(views), ...Object.keys(views.get()), ...Object.keys(list), ...Object.keys(list.actions), ...Object.keys(list.selectors), ...Object.keys(trash)]);
}

/** Every identifier the skill writes in a code span (code blocks are examples: left out). */
function citedNames(text: string): string[] {
  const prose = text.replace(/```[\s\S]*?```/g, '');
  const names = new Set<string>();
  for (const [, span] of prose.matchAll(/`([^`]+)`/g)) {
    if (/^[@./]|^npm |^[a-z-]+\/[a-z-]|^[a-z]+(?:-[a-z]+)+$/.test(span)) continue; // a package, a path or a command
    for (const [name] of span.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) if (name.length > 1) names.add(name); // `A`, `B`: placeholders
  }
  return [...names];
}

/** The source of the zodal packages. */
function sourceText(): string {
  const read = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? read(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [readFileSync(path.join(dir, e.name), 'utf8')] : [],
    );
  return ['core', 'store', 'ui'].flatMap((p) => read(path.join(root, 'packages', p, 'src'))).join('\n');
}

/** The body of `interface <name>`, `type <name> = {` or a schema `const <name> = z...(...)` in the source, or '' when absent. */
function bodyOf(source: string, name: string): string {
  const declared = source.search(new RegExp(`(?:interface|type) ${name}\\b[^{]*\\{`));
  const schema = declared < 0 ? source.search(new RegExp(`const ${name} = z\\.`)) : -1;
  const start = declared >= 0 ? declared : schema;
  if (start < 0) return '';
  const [open, shut] = declared >= 0 ? ['{', '}'] : ['(', ')'];
  let depth = 0;
  for (let i = source.indexOf(open, start); i < source.length; i++) {
    if (source[i] === open) depth++;
    else if (source[i] === shut && --depth === 0) return source.slice(start, i + 1);
  }
  return '';
}

describe('the zodal-views skill', () => {
  it('names only pieces that exist', () => {
    const exported = new Set([...Object.keys(core), ...Object.keys(store), ...Object.keys(ui)]);
    const own = members();
    const elsewhere = new Set(Object.values(ELSEWHERE).flat());
    const properties = new Set(Object.values(PROPERTIES).flat());
    const source = sourceText();
    const exportedType = (n: string) => new RegExp(`export (?:type|interface) ${n}\\b`).test(source);
    const unknown = citedNames(skill).filter((n) => !exported.has(n) && !own.has(n) && !elsewhere.has(n) && !properties.has(n) && !VALUE_WORDS.has(n) && !exportedType(n));
    expect(unknown).toEqual([]);
  });

  it('each property it names is declared by its interface', () => {
    const source = sourceText();
    const missing = Object.entries(PROPERTIES).flatMap(([iface, props]) => {
      const body = bodyOf(source, iface);
      if (!body) return props.length ? [`no interface ${iface}`] : [];
      return props.filter((p) => !new RegExp(`\\n\\s*(?:readonly\\s+)?${p}\\??\\s*[:(<]`).test(body)).map((p) => `${iface}.${p}`);
    });
    expect(missing).toEqual([]);
  });

  it('catches a name that does not exist', () => {
    expect(citedNames('call `views.publish()` or `bogusThing`')).toEqual(['views', 'publish', 'bogusThing']);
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
