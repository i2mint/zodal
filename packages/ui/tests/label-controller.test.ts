import { describe, it, expect, vi } from 'vitest';
import { createLabelController, labelViewFilter, TRIAGE_LABEL_SCHEME as S, slugifyLabel, labelSchemeProblems, inLabelView, resolveCustomLabel } from '../src/logic.js';
import type { LabelledChange, LabelViewFilter } from '../src/logic.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('createLabelController', () => {
  it('changes one item, says what happened and offers its undo', () => {
    const offers: string[] = [];
    const said: string[] = [];
    const c = createLabelController({ offerUndo: o => offers.push(o.message), announce: m => said.push(m) });
    const changed = c.apply('a', 'archive/done', 'key')!;
    expect(changed.changes).toEqual([{ id: 'a', change: expect.objectContaining({ added: ['archive/done'] }) }]);
    expect(changed.via).toBe('key');
    expect(c.labelsOf('a')).toEqual(['archive/done']);
    expect(offers).toEqual(['Archived · Done']);
    expect(said).toEqual(['Archived · Done']);
    expect(c.apply('a', 'archive/done')).toBeNull(); // nothing changed: no entry, no toast
    expect(offers).toHaveLength(1);
  });

  it('changes several items as one change with one message and one undo', () => {
    const seen: LabelledChange[] = [];
    const saved: string[] = [];
    const c = createLabelController({ labels: { a: [], b: ['saved'], c: ['archive'] }, onChange: x => seen.push(x), save: id => { saved.push(id); } });
    const changed = c.apply(['a', 'b', 'c'], 'archive')!;
    expect(changed.changes.map(x => x.id)).toEqual(['a', 'b']); // c already held it
    expect(changed.message).toBe('2 items: Archived');
    expect(saved).toEqual(['a', 'b']);
    expect(seen).toHaveLength(1);
    expect(c.undo()).toBe(true);
    expect(c.labelsOf('a')).toEqual([]);
    expect(c.labelsOf('b')).toEqual(['saved']); // the slot's earlier holder is back
    expect(seen[1]!.via).toBe('undo');
    expect(seen[1]!.changes).toHaveLength(2);
    expect(c.apply(['a', 'b'], 'archive', { message: '2 archived' })!.message).toBe('2 archived');
  });

  it("an offer's undo takes back its own change, whatever came after", () => {
    const undos: Array<() => void> = [];
    const c = createLabelController({ offerUndo: o => undos.push(o.undo) });
    c.apply('a', 'archive');
    c.apply('b', 'archive');
    undos[0]!(); // the first toast's button
    expect(c.labelsOf('a')).toEqual([]);
    expect(c.labelsOf('b')).toEqual(['archive']);
    expect(c.undo()).toBe(true); // the key still has b's change
    expect(c.labelsOf('b')).toEqual([]);
    expect(c.undo()).toBe(false);
  });

  it('undo keeps what was done to the item since', () => {
    const c = createLabelController();
    const first = c.apply('a', 'archive')!;
    c.apply('a', 'urgent');
    expect(first.undo()).toBe(true);
    expect(c.labelsOf('a')).toEqual(['urgent']);
    expect(first.undo()).toBe(false); // once
  });

  it('fresh data with the same labels does not lose the undo', () => {
    const c = createLabelController();
    c.apply('a', 'archive');
    c.setLabels('a', ['archive']);
    expect(c.undo()).toBe(true);
    expect(c.labelsOf('a')).toEqual([]);
  });

  it('a failed save goes back to what the store holds and says so', async () => {
    const said: string[] = [];
    const seen: LabelledChange[] = [];
    const c = createLabelController({ save: () => Promise.reject(new Error('offline')), announce: m => said.push(m), onChange: x => seen.push(x) });
    c.apply('a', 'archive');
    await flush();
    expect(c.labelsOf('a')).toEqual([]);
    expect(said).toContain('Could not save: the label was not changed');
    expect(seen[seen.length - 1]!.via).toBe('undo');
  });

  it('two failed saves of one item end where the store is, and saves never overlap', async () => {
    let running = 0;
    let most = 0;
    const c = createLabelController({
      save: () => new Promise((_, reject) => { running += 1; most = Math.max(most, running); setTimeout(() => { running -= 1; reject(new Error('no')); }, 5); }),
    });
    c.apply('a', 'archive');
    c.apply('a', 'urgent');
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(most).toBe(1);
    expect(c.labelsOf('a')).toEqual([]);
  });

  it('an earlier save failing does not undo a later one that worked', async () => {
    let call = 0;
    const c = createLabelController({ save: () => (++call === 1 ? Promise.reject(new Error('no')) : Promise.resolve()) });
    c.apply('a', 'archive');
    c.apply('a', 'urgent');
    await flush(); await flush();
    expect(c.labelsOf('a')).toEqual(['archive', 'urgent']);
  });

  it('keeps a bounded history and refuses a scheme with problems', () => {
    const c = createLabelController({ undoDepth: 2 });
    c.apply('a', 'urgent'); c.apply('b', 'urgent'); c.apply('c', 'urgent');
    expect(c.undo() && c.undo()).toBe(true);
    expect(c.undo()).toBe(false);
    expect(c.labelsOf('a')).toEqual(['urgent']);
    expect(() => createLabelController({ scheme: { families: [{ id: 'all', name: 'All' }] } })).toThrow(/view's id/);
    expect(labelSchemeProblems({ families: [], marks: [{ id: 'main', name: 'Main' }] })).toHaveLength(1);
  });

  it('counts and views read the held labels', () => {
    const c = createLabelController({ labels: { a: ['archive/done'], b: ['saved'], c: [] } });
    expect(c.counts(['a', 'b', 'c'], ['main', 'archive', 'all'])).toEqual({ main: 2, archive: 1, all: 3 });
    expect(c.inView('a', 'main')).toBe(false);
    expect(c.inUse().sort()).toEqual(['archive/done', 'saved']);
  });
});

describe('labelViewFilter', () => {
  const run = (f: LabelViewFilter, labels: string[]): boolean => {
    if ('and' in f) return f.and.every(x => run(x, labels));
    if ('not' in f) return !run(f.not, labels);
    return f.operator === 'arrayContains' ? labels.includes(f.value as string) : (f.value as string[]).some(v => labels.includes(v));
  };
  it('says what inLabelView says, as a filter a store can run', () => {
    const items = [[], ['archive'], ['archive/done'], ['archive/q3'], ['saved/pinned'], ['urgent'], ['urgent', 'archive/stale']];
    const inUse = items.flat();
    for (const view of ['main', 'all', 'archive', 'saved', 'archive/done', 'urgent']) {
      const filter = labelViewFilter(S, view, { inUse });
      for (const labels of items) expect([view, labels, run(filter, labels)]).toEqual([view, labels, inLabelView(S, labels, view)]);
    }
    expect(labelViewFilter(S, 'urgent', { field: 'tags' })).toEqual({ field: 'tags', operator: 'arrayContains', value: 'urgent' });
  });
});

describe('slugs', () => {
  it('keeps combining marks and tells C from C++ and C#', () => {
    expect(slugifyLabel('हिन्दी')).toBe('हिन्दी'.normalize('NFKC'));
    expect(new Set([slugifyLabel('C'), slugifyLabel('C++'), slugifyLabel('C#')]).size).toBe(3);
    expect(slugifyLabel('  Wait for Bob  ')).toBe('wait-for-bob');
    expect(slugifyLabel('++')).toBe('');
    expect(resolveCustomLabel({ families: [], reserved: ['asks'] }, 'Asks')).toEqual({ ok: false, reason: 'reserved' });
  });
});

describe('typed label names (i2mint/zodal#179)', () => {
  it('nameLabel keeps the name, replaces the scheme, and saves the names', async () => {
    const saved: Record<string, string>[] = [];
    const c = createLabelController({ saveNames: names => { saved.push({ ...names }); } });
    const before = c.scheme;
    expect(c.nameLabel('urgent', 'URGENT!')).toBe(true);
    expect(c.scheme).not.toBe(before);
    expect(c.scheme.names).toEqual({ urgent: 'URGENT!' });
    await vi.waitFor(() => expect(saved).toEqual([{ urgent: 'URGENT!' }]));
    expect(c.nameLabel('urgent', 'URGENT!')).toBe(false); // nothing new: no save
    expect(c.nameLabel('archive/done', 'All done')).toBe(false); // the scheme names its own
    expect(saved).toHaveLength(1);
    const changed = c.apply('a', 'urgent');
    expect(changed?.message).toContain('URGENT!');
  });

  it('starts from the names the host stored, and says when saving them fails', async () => {
    const announce = vi.fn();
    const c = createLabelController({
      scheme: { ...S, names: { 'saved/wait-for-bob': 'Wait for Bob' } },
      saveNames: () => Promise.reject(new Error('offline')),
      announce,
    });
    expect(resolveCustomLabel(c.scheme, 'wait for bob', 'saved')).toEqual({ ok: true, id: 'saved/wait-for-bob', name: 'Wait for Bob' });
    c.nameLabel('urgent', 'Urgent');
    await vi.waitFor(() => expect(announce).toHaveBeenCalledWith("Could not save the label's name"));
    expect(c.scheme.names).toEqual({ 'saved/wait-for-bob': 'Wait for Bob', urgent: 'Urgent' }); // still shown

    announce.mockClear();
    const thrower = createLabelController({ saveNames: () => { throw new Error('no'); }, announce });
    expect(thrower.nameLabel('x', 'X')).toBe(true);
    await vi.waitFor(() => expect(announce).toHaveBeenCalledWith("Could not save the label's name"));
  });

  it('saves names one after another, so an older save never lands after a newer one', async () => {
    const landed: Record<string, string>[] = [];
    let release!: () => void;
    const slow = new Promise<void>(r => { release = r; });
    let calls = 0;
    const c = createLabelController({
      saveNames: async names => {
        calls += 1;
        if (calls === 1) await slow;
        landed.push({ ...names });
      },
    });
    c.nameLabel('a', 'A');
    c.nameLabel('b', 'B');
    await Promise.resolve();
    expect(calls).toBe(1); // the second waits for the first
    release();
    await vi.waitFor(() => expect(landed).toHaveLength(2));
    expect(landed).toEqual([{ a: 'A' }, { a: 'A', b: 'B' }]);
  });

  it('says only the newest name save\'s failure', async () => {
    const announce = vi.fn();
    let calls = 0;
    const c = createLabelController({
      announce,
      saveNames: () => { calls += 1; return calls === 1 ? Promise.reject(new Error('flaky')) : Promise.resolve(); },
    });
    c.nameLabel('a', 'A');
    c.nameLabel('b', 'B');
    await vi.waitFor(() => expect(calls).toBe(2));
    await Promise.resolve();
    expect(announce).not.toHaveBeenCalledWith("Could not save the label's name");
  });

  it('refuses a scheme whose names are not strings', () => {
    expect(() => createLabelController({ scheme: { ...S, names: { x: '' } } })).toThrow(/name of label "x"/);
  });
});

describe('action feedback on the logic entry (i2mint/zodal#179)', () => {
  it('is the same as the root entry\'s', async () => {
    const logic = await import('../src/logic.js');
    const root = await import('../src/index.js');
    expect(logic.FEEDBACK_MS).toBe(root.FEEDBACK_MS);
    expect(logic.createActionFeedback).toBe(root.createActionFeedback);
    expect(logic.isCommandFailure({ ok: false, error: {} })).toBe(true);
    expect(logic.feedbackFor(50)).toBe(root.feedbackFor(50));
  });
});
