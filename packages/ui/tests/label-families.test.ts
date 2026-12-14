import { describe, it, expect } from 'vitest';
import {
  ALL_VIEW,
  MAIN_VIEW,
  TRIAGE_LABEL_SCHEME as S,
  applyLabel,
  canPurge,
  countLabelViews,
  defineLabelScheme,
  describeLabel,
  describeLabelChange,
  labelStatusText,
  familyOf,
  familyOptions,
  freeLabelOptions,
  hasLabel,
  impliedLabels,
  inLabelView,
  isHidden,
  labelInFamily,
  labelSchemeProblems,
  withLabelName,
  labelViews,
  removeLabel,
  resolveCustomLabel,
  revertLabelChange,
  runLabelAction,
  slugifyLabel,
  swipeActions,
  toggleLabel,
  type LabelScheme,
} from '../src/logic.js';

describe('the default scheme', () => {
  it('is sound and frozen', () => {
    expect(labelSchemeProblems(S)).toEqual([]);
    expect(Object.isFrozen(S.families[0])).toBe(true);
  });

  it('puts the hiding family on the trailing side and the keeping one on the leading side', () => {
    expect(S.families.find(f => f.side === 'trailing')).toMatchObject({ id: 'archive', hides: true });
    expect(S.families.find(f => f.side === 'leading')?.id).toBe('saved');
  });
});

describe('labelSchemeProblems', () => {
  it('names every fault at once', () => {
    const bad: LabelScheme = {
      families: [
        { id: 'a', name: 'A', side: 'leading', labels: [{ id: 'b/x', name: 'X' }, { id: 'a/Y', name: 'Y' }] },
        { id: 'b', name: 'B', side: 'leading' },
        { id: 'a', name: 'Again' },
      ],
      marks: [{ id: 'b', name: 'Mark' }],
    };
    const problems = labelSchemeProblems(bad).join('\n');
    expect(problems).toContain('"b/x" must be "a/<slug>"');
    expect(problems).toContain('"a/Y" must be "a/<slug>"');
    expect(problems).toContain('both sit on the leading side');
    expect(problems).toContain('"a" is used twice');
    expect(problems).toContain('mark "b" has a family\'s id');
    expect(() => defineLabelScheme(bad)).toThrow(/Invalid label scheme/);
  });
});

describe('a specific label carries its family', () => {
  it('by prefix, with nothing else stored', () => {
    expect(familyOf(S, 'archive/done')?.id).toBe('archive');
    expect(familyOf(S, 'archive/typed-by-me')?.id).toBe('archive');
    expect(familyOf(S, 'urgent')).toBeUndefined();
    expect(hasLabel(['archive/done'], 'archive')).toBe(true);
    expect(hasLabel(['archived'], 'archive')).toBe(false);
    expect(impliedLabels(S, ['archive/done', 'copied'])).toEqual(['archive', 'archive/done', 'copied']);
    expect(labelInFamily(['copied', 'saved/pinned'], 'saved')).toBe('saved/pinned');
  });

  it('hides the item when the family hides, and only then allows deleting for good', () => {
    expect(isHidden(S, ['archive/noise'])).toBe(true);
    expect(isHidden(S, ['saved', 'copied'])).toBe(false);
    expect(canPurge(S, ['archive'])).toBe(true);
    expect(canPurge(S, [])).toBe(false);
  });
});

describe('applyLabel', () => {
  it('keeps one label per slot: saving an archived item takes it out of the archive', () => {
    const change = applyLabel(S, ['archive/done', 'copied'], 'saved');
    expect(change.after).toEqual(['copied', 'saved']);
    expect(change.added).toEqual(['saved']);
    expect(change.removed).toEqual(['archive/done']);
  });

  it('replaces the general label with a specific one of the same family', () => {
    expect(applyLabel(S, ['archive'], 'archive/stale').after).toEqual(['archive/stale']);
  });

  it('stacks free labels and marks, without duplicates', () => {
    expect(applyLabel(S, ['saved'], 'copied').after).toEqual(['saved', 'copied']);
    expect(applyLabel(S, ['copied'], 'copied')).toMatchObject({ after: ['copied'], added: [], removed: [] });
  });

  it('is undone by putting `before` back', () => {
    const before = ['saved/pinned', 'urgent'];
    const change = applyLabel(S, before, 'archive');
    expect(revertLabelChange(change)).toEqual(before);
    expect(before).toEqual(['saved/pinned', 'urgent']);
  });
});

describe('removeLabel and toggleLabel', () => {
  it('takes a family off with its specific label', () => {
    expect(removeLabel(S, ['archive/done', 'copied'], 'archive').after).toEqual(['copied']);
  });

  it('toggles the family off an item that holds a specific label of it', () => {
    expect(toggleLabel(S, ['archive/done'], 'archive').after).toEqual([]);
    expect(toggleLabel(S, [], 'archive').after).toEqual(['archive']);
  });

  it('toggles a specific label on, off, and across', () => {
    expect(toggleLabel(S, ['archive/done'], 'archive/done').after).toEqual([]);
    expect(toggleLabel(S, ['archive/done'], 'archive/stale').after).toEqual(['archive/stale']);
  });
});

describe('labels a person types', () => {
  it('become a slug under the family, or a free label', () => {
    expect(slugifyLabel('  Wait for Bob / Q3 ')).toBe('wait-for-bob-q3');
    expect(resolveCustomLabel(S, 'Wait for Bob', 'saved')).toEqual({ ok: true, id: 'saved/wait-for-bob', name: 'Wait for Bob' });
    expect(resolveCustomLabel(S, 'Urgent')).toEqual({ ok: true, id: 'urgent', name: 'Urgent' });
  });

  it('resolve to the scheme\'s own label when the name matches one', () => {
    expect(resolveCustomLabel(S, 'follow up', 'saved')).toEqual({ ok: true, id: 'saved/follow-up', name: 'Follow up' });
  });

  it('are refused when empty, too long, reserved or not allowed', () => {
    expect(resolveCustomLabel(S, ' !! ')).toEqual({ ok: false, reason: 'empty' });
    expect(resolveCustomLabel(S, 'x'.repeat(60))).toEqual({ ok: false, reason: 'tooLong' });
    expect(resolveCustomLabel(S, 'Archive')).toEqual({ ok: false, reason: 'reserved' });
    expect(resolveCustomLabel(S, 'copied')).toEqual({ ok: false, reason: 'reserved' });
    expect(resolveCustomLabel({ ...S, allowCustom: false }, 'urgent')).toEqual({ ok: false, reason: 'notAllowed' });
  });

  it('are described from their id and offered once in use', () => {
    expect(describeLabel(S, 'saved/wait-for-bob')).toEqual({ id: 'saved/wait-for-bob', name: 'Wait for bob' });
    const inUse = ['saved/wait-for-bob', 'urgent', 'copied', 'archive/done'];
    expect(familyOptions(S, 'saved', inUse).map(l => l.id)).toEqual(['saved/pinned', 'saved/follow-up', 'saved/wait-for-bob']);
    expect(freeLabelOptions(S, inUse).map(l => l.id)).toEqual(['urgent']);
  });
  it('keep the name as typed once kept with withLabelName (i2mint/zodal#179)', () => {
    const typed = resolveCustomLabel(S, 'Wait for Bob (Q3)', 'saved');
    expect(typed).toEqual({ ok: true, id: 'saved/wait-for-bob-q3', name: 'Wait for Bob (Q3)' });
    if (!typed.ok) return;
    const named = withLabelName(S, typed.id, typed.name);
    expect(named.names).toEqual({ 'saved/wait-for-bob-q3': 'Wait for Bob (Q3)' });
    expect(S.names).toBeUndefined(); // the frozen default is left alone
    expect(describeLabel(named, 'saved/wait-for-bob-q3')).toEqual({ id: 'saved/wait-for-bob-q3', name: 'Wait for Bob (Q3)' });
    expect(familyOptions(named, 'saved', ['saved/wait-for-bob-q3']).at(-1)?.name).toBe('Wait for Bob (Q3)');
    // Typing it again, in other casing, gives back the label under its kept name.
    expect(resolveCustomLabel(named, 'wait for bob q3', 'saved')).toEqual({ ok: true, id: 'saved/wait-for-bob-q3', name: 'Wait for Bob (Q3)' });
    const free = withLabelName(named, 'urgent', '  URGENT ');
    expect(describeLabel(free, 'urgent').name).toBe('URGENT');
    expect(freeLabelOptions(free, ['urgent'])[0]?.name).toBe('URGENT');
  });

  it('withLabelName leaves the scheme as it is when there is nothing to keep', () => {
    expect(withLabelName(S, 'archive/done', 'All done')).toBe(S); // the scheme names its own labels
    expect(withLabelName(S, 'archive', 'Bin')).toBe(S);
    expect(withLabelName(S, 'copied', 'Copied!')).toBe(S);
    expect(withLabelName(S, 'urgent', '   ')).toBe(S);
    const once = withLabelName(S, 'urgent', 'Urgent!');
    expect(withLabelName(once, 'urgent', 'Urgent!')).toBe(once);
    expect(withLabelName(once, 'urgent', 'URGENT').names).toEqual({ urgent: 'URGENT' });
  });

  it('a name is read only from the scheme\'s own names, never an inherited property', () => {
    const named = withLabelName(S, 'urgent', 'Urgent!');
    expect(resolveCustomLabel(named, 'Constructor')).toEqual({ ok: true, id: 'constructor', name: 'Constructor' });
    expect(describeLabel(named, 'constructor')).toEqual({ id: 'constructor', name: 'Constructor' });
    expect(describeLabel(named, 'to-string').name).toBe('To string');
    expect(withLabelName(named, 'constructor', 'Constructor').names).toEqual({ urgent: 'Urgent!', constructor: 'Constructor' });
    const fromJson = { ...S, names: JSON.parse('{"__proto__": "x", "urgent": "Urgent!"}') as Record<string, string> };
    expect(describeLabel(fromJson, 'urgent').name).toBe('Urgent!');
  });

  it('withLabelName keeps no name for an id a person could not have typed', () => {
    expect(withLabelName(S, 'main', 'Main')).toBe(S);
    expect(withLabelName(S, 'all', 'All of it')).toBe(S);
    expect(withLabelName({ ...S, reserved: ['later'] }, 'later', 'Later').names).toBeUndefined();
    expect(withLabelName(S, 'Foo Bar', 'Foo Bar')).toBe(S);
    for (const id of ['my_label', 'a--b', 'a-', 'archive/a-', '\uFB01']) expect(withLabelName(S, id, 'X'), id).toBe(S);
    const named = { ...S, families: S.families.map(f => (f.id === 'archive' ? { ...f, labels: [{ id: 'archive/done', name: 'Finished' }] } : f)) };
    expect(resolveCustomLabel(named, 'finished', 'archive')).toMatchObject({ ok: true, id: 'archive/done' });
    expect(withLabelName(named, 'archive/finished', 'F')).toBe(named);
    expect(withLabelName(S, 'nofamily/x', 'X')).toBe(S);
    expect(withLabelName(S, 'saved/a/b', 'AB')).toBe(S);
    const closed = { ...S, families: S.families.map(f => (f.id === 'saved' ? { ...f, allowCustom: false } : f)) };
    expect(withLabelName(closed, 'saved/mine', 'Mine')).toBe(closed);
    expect(withLabelName({ ...S, allowCustom: false }, 'urgent', 'Urgent')).toEqual({ ...S, allowCustom: false });
    expect(withLabelName(S, 'saved/mine', 'Mine').names).toEqual({ 'saved/mine': 'Mine' });
  });

  it('slugifyLabel gives a slug back unchanged, so a typed name is always kept', () => {
    for (const text of ['e!\u0301', 'Cafe!\u0301 au lait', 'e\u{1F600}\u0301', 'x\u0301!\u0316', '\u1100!\u1161', 'Wait for Bob', 'C++']) {
      const slug = slugifyLabel(text);
      expect(slugifyLabel(slug), text).toBe(slug);
      const r = resolveCustomLabel(S, text);
      if (r.ok) expect(withLabelName(S, r.id, r.name).names?.[r.id], text).toBe(r.name);
    }
  });

  it('a scheme\'s names must be non-empty strings', () => {
    expect(labelSchemeProblems({ ...S, names: { urgent: '' } })).toEqual(['the name of label "urgent" must be a non-empty string']);
    expect(labelSchemeProblems({ ...S, names: { urgent: 'Urgent' } })).toEqual([]);
  });
});

describe('views', () => {
  const items = [[], ['saved'], ['archive/done'], ['archive', 'copied'], ['urgent']];

  it('offers the default view, one per family, then everything', () => {
    expect(labelViews(S).map(v => v.id)).toEqual([MAIN_VIEW, 'archive', 'saved', ALL_VIEW]);
    expect(labelViews(S, { main: 'Open' }, ['copied'])[3]).toMatchObject({ id: 'copied', name: 'Copied', kind: 'label' });
  });

  it('keeps hidden items out of the default view and counts each view', () => {
    expect(inLabelView(S, ['archive/done'], MAIN_VIEW)).toBe(false);
    expect(inLabelView(S, ['archive/done'], 'archive')).toBe(true);
    expect(countLabelViews(S, items, [MAIN_VIEW, 'archive', 'saved', 'copied', ALL_VIEW])).toEqual({
      main: 3, archive: 2, saved: 1, copied: 1, all: 5,
    });
  });
});

describe('swipeActions', () => {
  it('reveals More, one specific label, then the family\'s own button, which is the full swipe', () => {
    const actions = swipeActions(S, [], 'trailing');
    expect(actions.map(a => a.id)).toEqual(['more:archive', 'apply:archive/done', 'apply:archive']);
    expect(actions.at(-1)).toMatchObject({ name: 'Archive', primary: true });
    expect(swipeActions(S, [], 'leading').map(a => a.name)).toEqual(['More', 'Pinned', 'Save']);
  });

  it('offers to take the family off an item that holds it', () => {
    const actions = swipeActions(S, ['archive/done'], 'trailing');
    expect(actions.map(a => a.id)).toEqual(['more:archive', 'apply:archive/stale', 'remove:archive']);
    expect(actions[2].icon).toBe('archive-restore');
    expect(actions.at(-1)?.name).toBe('Restore');
  });

  it('returns nothing for a side with no family', () => {
    expect(swipeActions({ families: [{ id: 'x', name: 'X' }] }, [], 'leading')).toEqual([]);
  });

  it('runs as label changes with a sentence for the toast', () => {
    const [more, done, archive] = swipeActions(S, ['saved'], 'trailing');
    expect(runLabelAction(S, ['saved'], more!)).toMatchObject({ after: ['saved'], added: [] });
    const specific = runLabelAction(S, ['saved'], done!);
    expect(specific.after).toEqual(['archive/done']);
    expect(describeLabelChange(S, specific)).toBe('Archived · Done');
    expect(labelStatusText(S, 'saved/pinned')).toBe('Saved · Pinned');
    expect(labelStatusText(S, 'saved')).toBe('Saved');
    expect(labelStatusText(S, 'wait-for-bob')).toBe('Wait for bob');
    expect(describeLabelChange(S, runLabelAction(S, ['saved'], archive!))).toBe('Archived');
    expect(describeLabelChange(S, removeLabel(S, ['archive/done'], 'archive'))).toBe('Restored');
    expect(describeLabelChange(S, applyLabel(S, [], 'copied'))).toBe('Copied');
    expect(describeLabelChange(S, removeLabel(S, ['urgent'], 'urgent'))).toBe('Urgent removed');
    expect(describeLabelChange(S, applyLabel(S, ['copied'], 'copied'))).toBe('');
  });
});
