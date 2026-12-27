/**
 * Framework-free logic behind tag widgets (tag input, chip filter, chip cell).
 *
 * Nothing here touches the DOM: it decides what a typed draft means (an allowed
 * option, a new value, a duplicate, a refusal), which options match a query, how
 * a `contains` filter value is read and written, and how suggestion requests are
 * paced (debounced, the previous one aborted, stale results dropped). Renderer
 * packages (`@zodal/ui-vanilla`, `@zodal/ui-shadcn`) draw their widgets over it,
 * so every renderer means the same thing by a tag and by a `contains` filter (zodal#31).
 */

import type { FilterCondition, FilterExpression } from '@zodal/core';
import { isTypedElement, NUMERIC_TYPES, optionRaw, type VocabularyOption } from './generators/form-config.js';

export { optionRaw };
import type { Suggestion, SuggestionSource } from './registry/tester.js';

// ============================================================================
// Settings
// ============================================================================

/** The texts a tag widget shows or announces. Override any of them (i18n, tone). */
export interface TagMessages {
  added: (label: string) => string;
  removed: (label: string) => string;
  duplicate: (label: string) => string;
  notAllowed: (label: string) => string;
  /** Typed text that is no value of the element's type (`elementType`: a Zod type, such as `'number'`). */
  wrongType: (label: string, elementType: string) => string;
  /** Accessible name of a chip's remove button. */
  remove: (label: string) => string;
  /** Accessible name of the selected-values list. */
  selected: (fieldLabel: string) => string;
  /** Accessible name of the suggestion listbox. */
  suggestions: (fieldLabel: string) => string;
  loading: string;
  error: string;
  noMatches: string;
  /** Hint shown when the draft matches nothing but may be added as a new value. */
  pressEnterToAdd: (draft: string) => string;
  /** The overflow chip's accessible name: `n` hidden values, listed. */
  more: (n: number, labels: string) => string;
  /** The within-filter connective, said in words (OR within one field). */
  anyOf: string;
  /** The connective of a filter that needs every chosen value (AND within one field). */
  allOf: string;
}

/** What typed text is not, by the element's Zod type. */
const NOT_OF_TYPE: Readonly<Record<string, string>> = { number: 'is not a number', bigint: 'is not a whole number', boolean: 'is neither true nor false' };

export const DEFAULT_TAG_MESSAGES: TagMessages = {
  added: (label) => `${label} added`,
  removed: (label) => `${label} removed`,
  duplicate: (label) => `${label} is already added`,
  notAllowed: (label) => `${label} is not one of the allowed values`,
  wrongType: (label, elementType) => `${label} ${NOT_OF_TYPE[elementType] ?? 'cannot be added here'}`,
  remove: (label) => `Remove ${label}`,
  selected: (fieldLabel) => `Selected ${fieldLabel}`,
  suggestions: (fieldLabel) => `${fieldLabel} suggestions`,
  loading: 'Loading suggestions…',
  error: 'Could not load suggestions',
  noMatches: 'No matches',
  pressEnterToAdd: (draft) => `Press Enter to add “${draft}”`,
  more: (n, labels) => `${n} more: ${labels}`,
  anyOf: 'is any of',
  allOf: 'has all of',
};

/** Tunables of the tag widgets; every widget factory takes a `Partial<TagSettings>`. */
export interface TagSettings {
  /** Wait this long after the last keystroke before asking `suggest`. */
  debounceMs: number;
  /** At most this many suggestions (passed to `suggest` and enforced on its result). */
  limit: number;
  /** A chip cell shows this many chips, then "+N". */
  maxVisibleChips: number;
  /** A chip filter shows every option as a toggle up to this many; above it, a type-ahead. */
  maxToggleOptions: number;
  messages: TagMessages;
}

export const DEFAULT_TAG_SETTINGS: TagSettings = {
  debounceMs: 200,
  limit: 10,
  maxVisibleChips: 3,
  // faceted-filter-ux: past ~15-20 values a flat list stops working; search within it.
  maxToggleOptions: 15,
  messages: DEFAULT_TAG_MESSAGES,
};

/** Merge partial settings (and partial messages) over the defaults. */
export function resolveTagSettings(
  settings: Partial<Omit<TagSettings, 'messages'>> & { messages?: Partial<TagMessages> } = {},
): TagSettings {
  return {
    ...DEFAULT_TAG_SETTINGS,
    ...settings,
    messages: { ...DEFAULT_TAG_MESSAGES, ...settings.messages },
  };
}

// ============================================================================
// Values and options
// ============================================================================

/** A value as the schema stores it: a string, or `raw` of a numeric/boolean vocabulary. */
export type TagValue = string | number | boolean | bigint;

/** One choice a widget can offer: a vocabulary option or a suggestion. */
export type TagOption = VocabularyOption | Suggestion;

/** The string key a value is compared and keyed on (numbers stringified, as in `getVocabulary`). */
export function tagKey(value: unknown): string {
  return String(value);
}

/** Read a field value as a list: an array or a Set as is, nothing as empty, a scalar as one. */
export function toValueList(value: unknown): unknown[] {
  if (value == null) return [];
  if (Array.isArray(value)) return [...value];
  if (value instanceof Set) return [...value];
  return [value];
}


/** The option a stored value corresponds to, if any. */
export function findOption(options: readonly TagOption[] | undefined, value: unknown): TagOption | undefined {
  if (!options) return undefined;
  const key = tagKey(value);
  return options.find((o) => o.value === key);
}

/** The label to show for a stored value. */
export function labelOf(options: readonly TagOption[] | undefined, value: unknown): string {
  return findOption(options, value)?.label ?? tagKey(value);
}

/** The order of the matches: as the options come, or first those whose label or value starts with the query. */
export type MatchOrder = 'given' | 'prefixFirst';

/**
 * Options matching `query` (case-insensitive, label or value), minus the selected ones, at most
 * `limit`. With `order: 'prefixFirst'`, those that start with the query come before those that hold
 * it further on; within each, the order given is kept, so sort the options as you like beforehand.
 */
export function matchOptions(
  options: readonly TagOption[],
  query: string,
  selected: readonly unknown[],
  limit: number,
  { order = 'given' }: { order?: MatchOrder } = {},
): TagOption[] {
  const q = query.trim().toLowerCase();
  const taken = new Set(selected.map(tagKey));
  const first: TagOption[] = [];
  const later: TagOption[] = [];
  for (const o of options) {
    if (first.length >= limit) break;
    if (taken.has(o.value)) continue;
    const texts = [o.label.toLowerCase(), o.value.toLowerCase()];
    if (!texts.some((t) => t.includes(q))) continue;
    (order === 'given' || texts.some((t) => t.startsWith(q)) ? first : later).push(o);
  }
  return [...first, ...later].slice(0, Math.max(0, limit));
}

/** Options that belong together in a suggestion list, such as "used here" before "used elsewhere". */
export interface TagOptionGroup {
  id: string;
  /** Heading of the group. */
  label: string;
  options: readonly TagOption[];
}

/**
 * {@link matchOptions} over several groups, in the order of the groups. A value is offered once, in
 * the first group that has it, also when that group has no room left for it. `limit` is for each
 * group, so a long first group never hides the next one. Groups without a match are left out.
 */
export function matchOptionGroups(
  groups: readonly TagOptionGroup[],
  query: string,
  selected: readonly unknown[],
  limit: number,
  { order = 'prefixFirst' }: { order?: MatchOrder } = {},
): TagOptionGroup[] {
  const seen = new Set(selected.map(tagKey));
  const out: TagOptionGroup[] = [];
  for (const group of groups) {
    const options = matchOptions(group.options, query, [...seen], limit, { order });
    for (const o of group.options) seen.add(o.value);
    if (options.length) out.push({ ...group, options });
  }
  return out;
}

/** What committing a draft would do. */
export type DraftResolution =
  | { ok: true; value: TagValue; label: string }
  | { ok: false; reason: 'empty' | 'duplicate' | 'notAllowed' | 'wrongType'; label: string };

/**
 * Decide what a typed draft means. An exact (case-insensitive) match on an
 * allowed choice's value or label commits that choice (its `raw`); anything else
 * is a new value, accepted only when `allowCreate` is true, and read by the
 * field's `elementType` (a number for a number element, refused as `'wrongType'`
 * when it is not one; text when no type is given). So is a suggestion, which is
 * text too. A value already selected is refused as a duplicate.
 */
export function resolveDraft(
  draft: string,
  {
    choices,
    allowCreate,
    selected,
    elementType,
  }: { choices: readonly TagOption[]; allowCreate: boolean; selected: readonly unknown[]; elementType?: string },
): DraftResolution {
  const text = draft.trim();
  if (!text) return { ok: false, reason: 'empty', label: text };
  const lower = text.toLowerCase();
  const match = choices.find((o) => o.value.toLowerCase() === lower || o.label.toLowerCase() === lower);
  if (match) return resolveChoice(match, selected, { elementType });
  if (!allowCreate) return { ok: false, reason: 'notAllowed', label: text };
  return resolveChoice({ value: text, label: text }, selected, { elementType });
}

const DECIMAL_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

/** Typed text as an element of this Zod type; `undefined` when it is none. */
function readElement(text: string, elementType: string | undefined): TagValue | undefined {
  if (!isTypedElement(elementType)) return undefined;
  if (elementType === 'bigint') return /^[+-]?\d+$/.test(text) ? BigInt(text.replace('+', '')) : undefined;
  if (elementType === 'boolean') return /^(true|false)$/i.test(text) ? text.toLowerCase() === 'true' : undefined;
  if (elementType === undefined || !NUMERIC_TYPES.has(elementType)) return text;
  const number = DECIMAL_TEXT.test(text) ? Number(text) : NaN;
  // A whole number that JavaScript cannot hold would be stored as another one.
  return !Number.isFinite(number) || (/^[+-]?\d+\.?0*$/.test(text) && !Number.isSafeInteger(number)) ? undefined : number || 0; // no -0
}

/**
 * Commit a choice the user picked from a list (not typed). Refuses duplicates. A suggestion is text: give
 * `elementType` to have it read as the field's elements are, as in {@link resolveDraft}.
 */
export function resolveChoice(option: TagOption, selected: readonly unknown[], { elementType }: { elementType?: string } = {}): DraftResolution {
  const isText = !('kind' in option && option.kind) && !('raw' in option && option.raw !== undefined);
  const value = isText ? readElement(option.value, elementType) : optionRaw(option);
  // Text that was read as something else and stands for itself (`1e3`) is shown as what it is now.
  const label = isText && option.label === option.value && value !== undefined ? tagKey(value) : option.label;
  if (value === undefined) return { ok: false, reason: 'wrongType', label };
  if (selected.some((v) => tagKey(v) === tagKey(value))) return { ok: false, reason: 'duplicate', label };
  return { ok: true, value, label };
}

/** Split typed or pasted text into tags: commas and newlines separate, blanks are dropped. */
export function splitTags(text: string): string[] {
  return text.split(/[,\n]/).map((p) => p.trim()).filter(Boolean);
}

/** A suggestion as a widget option, carrying the vocabulary's `raw` when the value is in it. */
export function suggestionToOption(s: Suggestion, options: readonly TagOption[] | undefined): TagOption {
  return findOption(options, s.value) ?? { value: s.value, label: s.label };
}

// ============================================================================
// The `contains` filter value
// ============================================================================

/**
 * The value a chip filter emits: a ready `FilterCondition` using
 * `arrayContainsAny`, or `undefined` when nothing is selected (no filter).
 *
 * Always `arrayContainsAny`, even for one value: it is the OR within one field
 * that faceted filters use, it equals `arrayContains` for a single value, and
 * one operator keeps the value's shape stable (an array) as chips are added and
 * removed, so state, URLs and backends never see it flip between a scalar and a list.
 *
 * A TanStack column filter (`arrIncludesSome`, what `toColumnDefs` sets for `contains`)
 * wants the bare array: pass `condition.value` to `setFilterValue`, not the condition.
 */
export function toContainsFilter(field: string, values: readonly unknown[]): FilterCondition | undefined {
  if (values.length === 0) return undefined;
  return { field, operator: 'arrayContainsAny', value: [...values] };
}

/**
 * Read a chip filter's current selection from whatever the app holds: the
 * `FilterCondition` it emitted (`arrayContainsAny` or `arrayContains`), a bare
 * array, or a single value.
 */
export function fromContainsFilter(value: unknown): unknown[] {
  if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Set) && 'operator' in value) {
    return toValueList((value as FilterCondition).value);
  }
  return toValueList(value);
}

/**
 * The value a chip filter emits when an item must have every chosen value (`containsAll`): one
 * `arrayContains` per value under `and`, a single value as the bare condition, `undefined` when
 * nothing is selected. Made only of operators every store adapter knows.
 */
export function toContainsAllFilter(field: string, values: readonly unknown[]): FilterExpression | undefined {
  if (values.length === 0) return undefined;
  const conditions = values.map((value): FilterCondition => ({ field, operator: 'arrayContains', value }));
  return conditions.length === 1 ? conditions[0] : { and: conditions };
}

/**
 * Read the selection of an all-of chip filter on `field` back: from what
 * {@link toContainsAllFilter} emitted, a bare array or a single value, or an any-of condition on
 * the field (one that was an any-of filter keeps its chips). Anything else (another field's
 * condition, another operator, an `or`, a `not`) is not a selection of this filter: no chips. In
 * an `and`, which may hold other filters too, only this field's conditions that ask for one value
 * count, and only its own: the parts of an `and` inside it are not read, so add the filter of
 * {@link toContainsAllFilter} to others as `{ and: [...others, ...its conditions] }`.
 */
export function fromContainsAllFilter(field: string, value: unknown): unknown[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || value instanceof Set) return toValueList(value);
  const chips = (c: unknown): unknown[] => {
    if (!isCondition(c) || c.field !== field) return [];
    return c.operator === 'arrayContains' ? [c.value] : c.operator === 'arrayContainsAny' ? toValueList(c.value) : [];
  };
  const { and } = value as { and?: unknown };
  if (!Array.isArray(and)) return chips(value);
  return and.map(chips).filter((values) => values.length === 1).flat();
}

const isCondition = (value: unknown): value is FilterCondition =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && 'operator' in value;

// ============================================================================
// Suggestion pacing
// ============================================================================

/** What the suggestion list currently shows. */
export type SuggestionState =
  | { status: 'idle'; query: string; items: readonly Suggestion[] }
  | { status: 'loading'; query: string; items: readonly Suggestion[] }
  | { status: 'ready'; query: string; items: readonly Suggestion[] }
  | { status: 'error'; query: string; items: readonly Suggestion[]; error: unknown };

export interface SuggestionController {
  /** Ask for suggestions for `query`: debounced unless `immediate`; aborts the previous request. */
  request(query: string, options?: { immediate?: boolean }): void;
  /** Drop any pending or in-flight request; its result will be ignored. */
  cancel(): void;
}

/**
 * Pace calls to a `SuggestionSource`. Each `request` switches the state to
 * `loading` at once (the old list is cleared, never left showing for a new
 * query), waits `debounceMs`, aborts the previous request's `AbortSignal`, and
 * calls `suggest(query, field, { signal, limit })`. A result that arrives after
 * a newer request started is ignored even if the source ignored the signal.
 */
export function createSuggestionController({
  suggest,
  field,
  debounceMs,
  limit,
  onUpdate,
}: {
  suggest: SuggestionSource;
  field: string;
  debounceMs: number;
  limit: number;
  onUpdate: (state: SuggestionState) => void;
}): SuggestionController {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: AbortController | undefined;
  let seq = 0;

  const stop = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    inflight?.abort();
    inflight = undefined;
  };

  return {
    request(query, { immediate = false } = {}) {
      stop();
      const id = ++seq;
      onUpdate({ status: 'loading', query, items: [] });
      const run = async () => {
        timer = undefined;
        const controller = new AbortController();
        inflight = controller;
        const isStale = () => id !== seq || controller.signal.aborted;
        try {
          const result = await suggest(query, field, { signal: controller.signal, limit });
          if (isStale()) return;
          onUpdate({ status: 'ready', query, items: (result ?? []).slice(0, limit) });
        } catch (error) {
          if (isStale()) return;
          onUpdate({ status: 'error', query, items: [], error });
        }
      };
      if (immediate || debounceMs <= 0) void run();
      else timer = setTimeout(run, debounceMs);
    },
    cancel() {
      seq++;
      stop();
    },
  };
}
