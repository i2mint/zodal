/*! @zodal/ui logic · SPDX-License-Identifier: Apache-2.0 · Copyright 2026 Thor Whalen */
/**
 * Label families: the logic of labelling list items to put them out of the way or keep them close.
 *
 * A label is a path, `archive/done`. Its family is the first segment, so a specific label carries
 * its family's label by construction: an item labelled `archive/done` is, without anything else
 * being stored, also `archive`. A family may hide its items from the default view (they are kept,
 * never deleted), may sit on one side of a swipe (see `swipe.ts`), and may share a `slot` with
 * other families, in which case an item holds a label of at most one of them. Labels outside every
 * family are free: they stack. A scheme's `marks` are free labels the app sets itself ("copied").
 *
 * What an item stores is a flat array of label ids, most specific only. Every change returns the
 * list before and after, so undo is "put `before` back".
 *
 * Framework-free and zod-free: no DOM, no schema. The names follow `@zodal/groups-core`'s
 * `FamilyRule` (an exclusive family) so an adapter onto its edge model can follow. Research and
 * the decision: `docs/research/swipe-labels/synthesis.md`, `docs/adr/0003-labelled-rows-and-swipe-actions.md`.
 */

/** One label a person can pick: its id (a path), its display name, an icon name, a hint. */
export interface LabelDef {
  /** The id stored on items. A specific label of family `f` is `f/<slug>`. */
  id: string;
  /** Display text, one or two words. */
  name: string;
  /** An icon name in the host's icon set (the defaults are Lucide names). */
  icon?: string;
  /** One line saying when to use it. */
  description?: string;
}

import type { SwipeSide } from './swipe.js';
export type { SwipeSide };

/** A family of labels: one general label (the family's own id) and its specific labels. */
export interface LabelFamily extends LabelDef {
  /** The verb on the button that applies the family's general label ("Archive", "Save"). */
  verb?: string;
  /** The verb on the button that takes the family off an item ("Restore", "Unsave"). */
  undoVerb?: string;
  /** The status text once the general label is applied ("Archived"). Default: the name. */
  appliedText?: string;
  /** The status text once the family is taken off an item ("Restored"). */
  removedText?: string;
  /** The icon of the button that takes the family off an item. Default: the family's icon. */
  undoIcon?: string;
  /** Which swipe reveals this family. At most one family per side. */
  side?: SwipeSide;
  /** True when items carrying the family leave the default view. They are kept. */
  hides?: boolean;
  /** Families with the same slot exclude each other: an item holds a label of at most one. */
  slot?: string;
  /** The family's specific labels, each with an id starting `<family id>/`. */
  labels?: LabelDef[];
  /** May a person add their own specific labels to this family? Default true. */
  allowCustom?: boolean;
}

/** What a list offers: its families, its marks, and whether free labels may be typed. */
export interface LabelScheme {
  readonly families: readonly LabelFamily[];
  /** Free labels the app sets itself, shown but not offered for typing ("copied"). */
  readonly marks?: readonly LabelDef[];
  /** May a person type free labels (outside every family)? Default true. */
  allowCustom?: boolean;
  /** Ids a typed free label may not take: the host's own words (the names of its other views, say). */
  readonly reserved?: readonly string[];
  /**
   * The names people typed for the labels they made (`{ 'wait-for-bob': 'Wait for Bob' }`), which
   * the id alone cannot give back: its slug lost the casing and whatever it dropped. `withLabelName`
   * adds one; the host stores them where it stores labels and passes them back here. A label the
   * scheme defines keeps its own name.
   */
  readonly names?: Readonly<Record<string, string>>;
}

/** A change to one item's labels. Undo is `before`. */
export interface LabelChange {
  before: string[];
  after: string[];
  added: string[];
  removed: string[];
}

/** The separator between a family and its specific label. */
export const LABEL_SEPARATOR = '/';

/** The longest a typed label's slug may be. */
export const MAX_LABEL_LENGTH = 40;

/** The view ids every scheme has, beside one per label. */
export const MAIN_VIEW = 'main';
export const ALL_VIEW = 'all';

/**
 * The default scheme: one family to put things away, one to keep them close, and a mark for
 * "copied". Short names, Lucide icons. Pass your own scheme to rename or replace any of it.
 */
export const TRIAGE_LABEL_SCHEME: LabelScheme = deepFreeze({
  families: [
    {
      id: 'archive',
      name: 'Archive',
      verb: 'Archive',
      undoVerb: 'Restore',
      appliedText: 'Archived',
      removedText: 'Restored',
      icon: 'archive',
      undoIcon: 'archive-restore',
      description: 'Out of the main view, kept',
      side: 'trailing',
      hides: true,
      slot: 'disposition',
      labels: [
        { id: 'archive/done', name: 'Done', icon: 'circle-check', description: 'Handled' },
        { id: 'archive/stale', name: 'Stale', icon: 'circle-x', description: 'No longer relevant' },
        { id: 'archive/filed', name: 'Filed', icon: 'library', description: 'Kept for reference' },
        { id: 'archive/noise', name: 'Noise', icon: 'bell-off', description: 'Never needed it' },
      ],
    },
    {
      id: 'saved',
      name: 'Saved',
      verb: 'Save',
      undoVerb: 'Unsave',
      appliedText: 'Saved',
      removedText: 'Unsaved',
      icon: 'bookmark',
      undoIcon: 'bookmark-minus',
      description: 'Worth coming back to',
      side: 'leading',
      slot: 'disposition',
      labels: [
        { id: 'saved/pinned', name: 'Pinned', icon: 'pin', description: 'Stays at the top' },
        { id: 'saved/follow-up', name: 'Follow up', icon: 'flag', description: 'I have to act on it' },
      ],
    },
  ],
  marks: [{ id: 'copied', name: 'Copied', icon: 'copy-check', description: 'Taken elsewhere' }],
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value as object)) deepFreeze(inner);
  }
  return value;
}

/**
 * The problems in a scheme, as sentences; empty when it is sound. Checked: ids are unique slugs,
 * a specific label's id starts with its family's, at most one family per swipe side.
 */
export function labelSchemeProblems(scheme: LabelScheme): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const sides = new Map<SwipeSide, string>();
  const note = (id: string, where: string) => {
    if (seen.has(id)) problems.push(`label id "${id}" is used twice (${where})`);
    seen.add(id);
  };
  for (const family of scheme.families) {
    note(family.id, 'family');
    if (family.id === MAIN_VIEW || family.id === ALL_VIEW) problems.push(`family id "${family.id}" is a view's id`);
    if (!isSlug(family.id)) problems.push(`family id "${family.id}" must be one lowercase segment (letters, digits, - or _)`);
    if (family.side) {
      const other = sides.get(family.side);
      if (other) problems.push(`families "${other}" and "${family.id}" both sit on the ${family.side} side; a side has one family`);
      sides.set(family.side, family.id);
    }
    for (const label of family.labels ?? []) {
      note(label.id, `family "${family.id}"`);
      const [head, tail, ...rest] = label.id.split(LABEL_SEPARATOR);
      if (head !== family.id || !tail || rest.length > 0 || !isSlug(tail)) {
        problems.push(`label id "${label.id}" must be "${family.id}${LABEL_SEPARATOR}<slug>"`);
      }
    }
  }
  for (const [id, name] of Object.entries(scheme.names ?? {})) {
    if (typeof name !== 'string' || !name.trim()) problems.push(`the name of label "${id}" must be a non-empty string`);
  }
  for (const mark of scheme.marks ?? []) {
    note(mark.id, 'marks');
    if (!isSlug(mark.id)) problems.push(`mark id "${mark.id}" must be one lowercase segment`);
    if (scheme.families.some(f => f.id === mark.id)) problems.push(`mark "${mark.id}" has a family's id`);
    if (mark.id === MAIN_VIEW || mark.id === ALL_VIEW) problems.push(`mark id "${mark.id}" is a view's id`);
  }
  return problems;
}

/** Return the scheme, or throw one error listing everything wrong with it. */
export function defineLabelScheme(scheme: LabelScheme): LabelScheme {
  const problems = labelSchemeProblems(scheme);
  if (problems.length > 0) throw new Error(`Invalid label scheme: ${problems.join('; ')}.`);
  return scheme;
}

function isSlug(text: string): boolean {
  return /^[\p{Ll}\p{Lo}\p{N}][\p{Ll}\p{Lo}\p{M}\p{N}_+#-]*$/u.test(text) && text.length <= MAX_LABEL_LENGTH;
}

/** The first segment of a label id: its family's id when it has a family. */
export function labelHead(id: string): string {
  const cut = id.indexOf(LABEL_SEPARATOR);
  return cut < 0 ? id : id.slice(0, cut);
}

/** The family a label belongs to (the family's own id included), or undefined for a free label. */
export function familyOf(scheme: LabelScheme, id: string): LabelFamily | undefined {
  const head = labelHead(id);
  return scheme.families.find(f => f.id === head);
}

/** Does the item carry `id`, as itself or through a more specific label (`archive` via `archive/done`)? */
export function hasLabel(labels: readonly string[], id: string): boolean {
  const prefix = id + LABEL_SEPARATOR;
  return labels.some(l => l === id || l.startsWith(prefix));
}

/** The item's labels with every implied family label added: what a filter or a query matches on. */
export function impliedLabels(scheme: LabelScheme, labels: readonly string[]): string[] {
  const out: string[] = [];
  const push = (id: string) => { if (!out.includes(id)) out.push(id); };
  for (const id of labels) {
    const family = familyOf(scheme, id);
    if (family) push(family.id);
    push(id);
  }
  return out;
}

/** The label the item holds in a family (the specific one when there is one), or undefined. */
export function labelInFamily(labels: readonly string[], familyId: string): string | undefined {
  const prefix = familyId + LABEL_SEPARATOR;
  return labels.find(l => l.startsWith(prefix)) ?? labels.find(l => l === familyId);
}

/** Is the item out of the default view (it carries a family that hides)? */
export function isHidden(scheme: LabelScheme, labels: readonly string[]): boolean {
  return labels.some(l => familyOf(scheme, l)?.hides === true);
}

/** May the item be deleted for good? Only once it has been put away: delete is a second step. */
export function canPurge(scheme: LabelScheme, labels: readonly string[]): boolean {
  return isHidden(scheme, labels);
}

function change(before: readonly string[], after: string[]): LabelChange {
  return {
    before: [...before],
    after,
    added: after.filter(l => !before.includes(l)),
    removed: before.filter(l => !after.includes(l)),
  };
}

/**
 * Put a label on an item. A family label replaces whatever the item held in that family and in
 * every family sharing its slot; a free label or a mark is added beside the rest.
 */
export function applyLabel(scheme: LabelScheme, labels: readonly string[], id: string): LabelChange {
  const family = familyOf(scheme, id);
  if (!family) return change(labels, labels.includes(id) ? [...labels] : [...labels, id]);
  const rivals = scheme.families.filter(f => f.id === family.id || (family.slot !== undefined && f.slot === family.slot));
  const kept = labels.filter(l => !rivals.some(f => labelHead(l) === f.id));
  return change(labels, [...kept, id]);
}

/** Take a label off an item. Taking a family off takes its specific labels with it. */
export function removeLabel(_scheme: LabelScheme, labels: readonly string[], id: string): LabelChange {
  const prefix = id + LABEL_SEPARATOR;
  return change(labels, labels.filter(l => l !== id && !l.startsWith(prefix)));
}

/**
 * Apply the label, or take it off when the item already holds exactly it. Toggling a family's
 * general label off an item that holds one of its specific labels takes the family off.
 */
export function toggleLabel(scheme: LabelScheme, labels: readonly string[], id: string): LabelChange {
  const family = familyOf(scheme, id);
  const isFamily = family !== undefined && family.id === id;
  if (isFamily ? hasLabel(labels, id) : labels.includes(id)) return removeLabel(scheme, labels, id);
  return applyLabel(scheme, labels, id);
}

/** The labels to restore to undo a change. */
export function revertLabelChange(labelChange: LabelChange): string[] {
  return [...labelChange.before];
}

/** A typed label, resolved: the id to store, or why it cannot be one. */
export type CustomLabelResult =
  | { ok: true; id: string; name: string }
  | { ok: false; reason: 'empty' | 'tooLong' | 'reserved' | 'notAllowed' };

/**
 * Turn typed text into a slug: lowercase, spaces and separators to hyphens. Letters keep their
 * combining marks (most Indic and Arabic-script words are unreadable without them), and `+` and
 * `#` stay so that "C", "C++" and "C#" are three labels. The rest is dropped.
 */
export function slugifyLabel(text: string): string {
  return text
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s/_.]+/g, '-')
    .replace(/[^\p{Ll}\p{Lo}\p{M}\p{N}+#-]/gu, '')
    .replace(/^[\p{M}+#-]+/u, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    // Composed again: a character dropped between a letter and its mark leaves the pair apart,
    // and a slug must come out of slugifyLabel unchanged.
    .normalize('NFC');
}

/**
 * Resolve text a person typed into a label id, under a family (`archive/<slug>`) or free.
 * Typing the name of a label the scheme already has returns that label; typing one a person made
 * before returns it under the name it was first given (`scheme.names`). Otherwise `name` is the
 * text as typed: keep it with `withLabelName` so it is shown that way.
 */
export function resolveCustomLabel(scheme: LabelScheme, text: string, familyId?: string): CustomLabelResult {
  const slug = slugifyLabel(text);
  if (!slug) return { ok: false, reason: 'empty' };
  if (slug.length > MAX_LABEL_LENGTH) return { ok: false, reason: 'tooLong' };
  const family = familyId === undefined ? undefined : scheme.families.find(f => f.id === familyId);
  if (family) {
    if (family.allowCustom === false) return { ok: false, reason: 'notAllowed' };
    const id = family.id + LABEL_SEPARATOR + slug;
    const known = (family.labels ?? []).find(l => l.id === id || slugifyLabel(l.name) === slug);
    return { ok: true, id: known?.id ?? id, name: known?.name ?? keptName(scheme, id) ?? text.trim() };
  }
  if (scheme.allowCustom === false) return { ok: false, reason: 'notAllowed' };
  const taken = scheme.families.some(f => f.id === slug) || (scheme.marks ?? []).some(m => m.id === slug);
  if (taken || slug === MAIN_VIEW || slug === ALL_VIEW || (scheme.reserved ?? []).includes(slug)) return { ok: false, reason: 'reserved' };
  return { ok: true, id: slug, name: keptName(scheme, slug) ?? text.trim() };
}

/** The name kept for `id` in `scheme.names`: an own string property only (never `constructor`). */
function keptName(scheme: LabelScheme, id: string): string | undefined {
  const names = scheme.names;
  if (!names || !Object.hasOwn(names, id)) return undefined;
  const name = names[id];
  return typeof name === 'string' ? name : undefined;
}

/** Could `resolveCustomLabel` give this id for something a person typed? */
function isTypedId(scheme: LabelScheme, id: string): boolean {
  // A part the resolver gives is its own slug (`slugifyLabel` returns a slug unchanged).
  const slugged = (part: string) => part.length > 0 && part.length <= MAX_LABEL_LENGTH && slugifyLabel(part) === part;
  const [head, tail, ...rest] = id.split(LABEL_SEPARATOR);
  if (rest.length > 0 || !head) return false;
  if (tail !== undefined) {
    const family = scheme.families.find(f => f.id === head);
    // A tail that names one of the family's own labels resolves to that label instead.
    return family !== undefined && family.allowCustom !== false && slugged(tail)
      && !(family.labels ?? []).some(l => slugifyLabel(l.name) === tail);
  }
  return scheme.allowCustom !== false && slugged(head) && head !== MAIN_VIEW && head !== ALL_VIEW
    && !(scheme.reserved ?? []).includes(head);
}

/** Is `id` one of the scheme's own labels (a family, a specific label it lists, or a mark)? */
function isDefined(scheme: LabelScheme, id: string): boolean {
  return scheme.families.some(f => f.id === id || (f.labels ?? []).some(l => l.id === id))
    || (scheme.marks ?? []).some(m => m.id === id);
}

/**
 * The scheme with `name` kept for the label `id` a person made, so `describeLabel` shows it as
 * typed. The same scheme back when there is nothing to keep: a label the scheme defines, an id
 * `resolveCustomLabel` could not have given (a view's, a reserved one, one under a family that
 * takes no typed labels), an empty name, or the name already kept. Store the result's `names`
 * where the labels are stored.
 */
export function withLabelName(scheme: LabelScheme, id: string, name: string): LabelScheme {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || isDefined(scheme, id) || !isTypedId(scheme, id) || keptName(scheme, id) === trimmed) return scheme;
  return { ...scheme, names: { ...scheme.names, [id]: trimmed } };
}

/**
 * A label's definition in the scheme; for a label a person made, its kept name (`scheme.names`),
 * else a name made from its id (`wait-for-bob` is "Wait for bob").
 */
export function describeLabel(scheme: LabelScheme, id: string): LabelDef {
  for (const family of scheme.families) {
    if (family.id === id) return family;
    const found = (family.labels ?? []).find(l => l.id === id);
    if (found) return found;
  }
  const mark = (scheme.marks ?? []).find(m => m.id === id);
  if (mark) return mark;
  const typed = keptName(scheme, id);
  if (typed) return { id, name: typed };
  const tail = id.slice(id.lastIndexOf(LABEL_SEPARATOR) + 1).replace(/-/g, ' ');
  return { id, name: tail.charAt(0).toUpperCase() + tail.slice(1) };
}

/**
 * A family's specific labels to offer in a picker: the scheme's, then the ones people typed that
 * are in use (`inUse` is every label id seen on the list's items).
 */
export function familyOptions(scheme: LabelScheme, familyId: string, inUse: Iterable<string> = []): LabelDef[] {
  const family = scheme.families.find(f => f.id === familyId);
  if (!family) return [];
  const out = [...(family.labels ?? [])];
  const prefix = family.id + LABEL_SEPARATOR;
  for (const id of inUse) {
    if (id.startsWith(prefix) && !out.some(l => l.id === id)) out.push(describeLabel(scheme, id));
  }
  return out;
}

/** The free labels in use (outside every family, marks excluded), for a picker. */
export function freeLabelOptions(scheme: LabelScheme, inUse: Iterable<string> = []): LabelDef[] {
  const out: LabelDef[] = [];
  for (const id of inUse) {
    if (familyOf(scheme, id) || (scheme.marks ?? []).some(m => m.id === id)) continue;
    if (!out.some(l => l.id === id)) out.push(describeLabel(scheme, id));
  }
  return out;
}

/** A view of a labelled list: the default one, one per label, or everything. */
export interface LabelView {
  /** `main`, `all`, or a label id. */
  id: string;
  name: string;
  icon?: string;
  kind: 'main' | 'family' | 'label' | 'all';
}

/** Names for the two views that are not labels. */
export interface LabelViewNames {
  main?: string;
  all?: string;
}

/**
 * The views to offer as filter chips: the default view (everything not hidden), one per family,
 * then everything. Pass `extra` label ids (specific, free or marks) to offer them too.
 */
export function labelViews(scheme: LabelScheme, names: LabelViewNames = {}, extra: readonly string[] = []): LabelView[] {
  const views: LabelView[] = [{ id: MAIN_VIEW, name: names.main ?? 'Inbox', kind: 'main' }];
  for (const family of scheme.families) {
    views.push({ id: family.id, name: family.name, icon: family.icon, kind: 'family' });
  }
  for (const id of extra) {
    const def = describeLabel(scheme, id);
    if (!views.some(v => v.id === id)) views.push({ id, name: def.name, icon: def.icon, kind: 'label' });
  }
  views.push({ id: ALL_VIEW, name: names.all ?? 'All', kind: 'all' });
  return views;
}

/** Is an item with these labels in the view? */
export function inLabelView(scheme: LabelScheme, labels: readonly string[], viewId: string): boolean {
  if (viewId === ALL_VIEW) return true;
  if (viewId === MAIN_VIEW) return !isHidden(scheme, labels);
  return hasLabel(labels, viewId);
}

/** A filter over the field that holds an item's labels, in the shape of zodal's `FilterExpression`. */
export type LabelViewFilter =
  | { field: string; operator: 'arrayContains' | 'arrayContainsAny'; value: unknown }
  | { and: LabelViewFilter[] }
  | { not: LabelViewFilter };

/**
 * A label view as a filter a store can run: the same answer as `inLabelView`, as data.
 * `inUse` names the labels items actually hold, so a typed label inside a family (`archive/q3`)
 * is matched too; without it only the scheme's own labels are.
 */
export function labelViewFilter(
  scheme: LabelScheme,
  viewId: string,
  options: { field?: string; inUse?: Iterable<string> } = {},
): LabelViewFilter {
  const field = options.field ?? 'labels';
  const used = [...(options.inUse ?? [])];
  const under = (head: string) => {
    const family = scheme.families.find(f => f.id === head);
    const ids = new Set<string>([head]);
    for (const label of family?.labels ?? []) ids.add(label.id);
    for (const id of used) if (id === head || id.startsWith(head + LABEL_SEPARATOR)) ids.add(id);
    return [...ids];
  };
  if (viewId === ALL_VIEW) return { and: [] };
  if (viewId === MAIN_VIEW) {
    const hiding = scheme.families.filter(f => f.hides).flatMap(f => under(f.id));
    return hiding.length ? { not: { field, operator: 'arrayContainsAny', value: hiding } } : { and: [] };
  }
  const ids = under(viewId);
  return ids.length > 1
    ? { field, operator: 'arrayContainsAny', value: ids }
    : { field, operator: 'arrayContains', value: viewId };
}

/** How many of the items each view holds. `items` is each item's labels. */
export function countLabelViews(
  scheme: LabelScheme,
  items: Iterable<readonly string[]>,
  viewIds: readonly string[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const id of viewIds) counts[id] = 0;
  for (const labels of items) {
    for (const id of viewIds) if (inLabelView(scheme, labels, id)) counts[id] += 1;
  }
  return counts;
}

/** One button a swipe reveals, or one line of a row's menu. */
export interface LabelAction {
  /** Unique within the row: `apply:archive`, `remove:archive`, `apply:archive/done`, `more:archive`. */
  id: string;
  kind: 'apply' | 'remove' | 'more';
  /** The label applied or removed; for `more`, the family whose labels to show. */
  label: string;
  family: string;
  name: string;
  icon?: string;
  /** True on the one action a full swipe runs. */
  primary?: boolean;
}

/** How many buttons a side shows, and how many of them are specific labels. */
export interface SwipeActionOptions {
  /** Specific labels shown beside the family's own button. Default 1; platforms cap a side at three. */
  quick?: number;
  /** Offer "More…" (the family's full list)? Default true when the family has anything more to show. */
  more?: boolean;
  /** The "More…" button's text. */
  moreName?: string;
  /** The button that takes a family off when the family names no `undoVerb`. */
  removeName?: string;
}

/** The few words the label logic says itself, for a host in another language. */
export interface LabelWords {
  /** After a label with no family was taken off: `(name) => "Urgent removed"`. */
  removed?: (name: string) => string;
}

/**
 * The buttons a partial swipe on one side reveals for an item, outermost last: "More…", the
 * family's first specific labels, then the family's own button, which a full swipe runs. On an
 * item that already holds the family, that button takes it off instead.
 */
export function swipeActions(
  scheme: LabelScheme,
  labels: readonly string[],
  side: SwipeSide,
  options: SwipeActionOptions = {},
): LabelAction[] {
  const family = scheme.families.find(f => f.side === side);
  if (!family) return [];
  const held = labelInFamily(labels, family.id);
  const specifics = family.labels ?? [];
  const quick = specifics.filter(l => l.id !== held).slice(0, options.quick ?? 1);
  const out: LabelAction[] = [];
  const wantsMore = options.more ?? (specifics.length > quick.length || family.allowCustom !== false);
  if (wantsMore) {
    out.push({ id: `more:${family.id}`, kind: 'more', label: family.id, family: family.id, name: options.moreName ?? 'More', icon: 'ellipsis' });
  }
  for (const label of quick) {
    out.push({ id: `apply:${label.id}`, kind: 'apply', label: label.id, family: family.id, name: label.name, icon: label.icon });
  }
  out.push(held === undefined
    ? { id: `apply:${family.id}`, kind: 'apply', label: family.id, family: family.id, name: family.verb ?? family.name, icon: family.icon, primary: true }
    : { id: `remove:${family.id}`, kind: 'remove', label: family.id, family: family.id, name: family.undoVerb ?? options.removeName ?? 'Remove', icon: family.undoIcon ?? family.icon, primary: true });
  return out;
}

/** What an action does to an item's labels (`more` changes nothing: it opens the picker). */
export function runLabelAction(scheme: LabelScheme, labels: readonly string[], action: Pick<LabelAction, 'kind' | 'label'>): LabelChange {
  if (action.kind === 'apply') return applyLabel(scheme, labels, action.label);
  if (action.kind === 'remove') return removeLabel(scheme, labels, action.label);
  return change(labels, [...labels]);
}

/**
 * What an item holding the label is said to be, the same words on a chip, in a toast and in a
 * status line: the family's state for its general label ("Archived"), the state and the name for a
 * specific one ("Archived · Done"), the name alone for a mark or a free label ("Copied").
 */
export function labelStatusText(scheme: LabelScheme, id: string): string {
  const family = familyOf(scheme, id);
  const def = describeLabel(scheme, id);
  if (!family) return def.name;
  const state = family.appliedText ?? family.name;
  return family.id === id ? state : `${state} · ${def.name}`;
}

/**
 * A short sentence for a status line or an undo toast: what the change did to the item
 * ("Archived", "Archived · Done", "Restored", "Copied"). Empty when nothing changed.
 */
export function describeLabelChange(scheme: LabelScheme, labelChange: LabelChange, words: LabelWords = {}): string {
  const added = labelChange.added[0];
  if (added !== undefined) return labelStatusText(scheme, added);
  const removed = labelChange.removed[0];
  if (removed === undefined) return '';
  const family = familyOf(scheme, removed);
  const name = describeLabel(scheme, removed).name;
  return family?.removedText ?? (words.removed ? words.removed(name) : `${name} removed`);
}
