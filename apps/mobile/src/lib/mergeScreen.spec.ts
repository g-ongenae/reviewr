import type { AutosaveState } from '@reviewr/autosave';
import {
  createReconciliation,
  dismissOrphan,
  keepEarlierChoice,
  recompute,
  resolveConflict,
  type SessionState,
} from '@reviewr/reconcile';
import { describe, expect, it } from 'vitest';
import { changedAgain, conflictCard, handEditStart, mergeFooter, paragraphs, pendingMerge } from './mergeScreen';

const base = 'The cat sat on the mat.\n\nIt was a quiet day.';
const mine = 'The black cat sat on the rug.\n\nIt was a quiet day.';
const theirs = 'The cat sat on the sofa.\n\nIt was a quiet day.';

const idle = { busy: false, pending: false };

describe('mergeFooter', () => {
  it('offers a text with no conflict for confirmation, with every change applied', () => {
    const state = createReconciliation(base, mine, 'The cat slept on the mat.\n\nIt was a quiet day.');
    expect(state.conflicts).toEqual([]);
    expect(mergeFooter(state, idle)).toEqual({
      status: 'No overlapping changes: check the text, then confirm.',
      text: 'The black cat slept on the rug.\n\nIt was a quiet day.',
    });
  });

  it('offers Confirm only once every conflict is resolved', () => {
    const state = createReconciliation(base, mine, theirs);
    expect(state.conflicts).toHaveLength(1);
    expect(mergeFooter(state, idle)).toEqual({ status: '1 conflict to look at' });
    const resolved = resolveConflict(state, 0, 'theirs');
    expect(mergeFooter(resolved, idle)).toEqual({
      status: 'Everything is resolved.',
      text: 'The black cat sat on the sofa.\n\nIt was a quiet day.',
    });
  });

  it('offers nothing while saving, or while a stopped merge waits to be retried or discarded', () => {
    const state = resolveConflict(createReconciliation(base, mine, theirs), 0, 'mine');
    expect(mergeFooter(state, { busy: true, pending: false })).toEqual({ status: 'Saving the merged text…' });
    expect(mergeFooter(state, { busy: false, pending: true })).toEqual({
      status: 'Your merged text waits above.',
    });
  });
});

describe('conflictCard', () => {
  it('shows the choice made, and a field for "Keep both" and "Edit by hand"', () => {
    let state = createReconciliation(base, mine, theirs);
    expect(conflictCard(state, 0, idle)).toEqual({
      key: expect.any(String),
      title: 'Conflict 1 of 1',
      editable: true,
      resolved: false,
      recheck: false,
      chosen: undefined,
      edit: undefined,
      keepEarlier: false,
    });
    state = resolveConflict(state, 0, 'mine');
    expect(conflictCard(state, 0, idle)).toMatchObject({ resolved: true, chosen: 'mine', edit: undefined });
    state = resolveConflict(state, 0, 'both');
    expect(conflictCard(state, 0, idle)?.edit?.value).toBe('rugsofa');
    state = resolveConflict(state, 0, { edit: 'carpet' });
    expect(conflictCard(state, 0, idle)).toMatchObject({
      chosen: 'edit',
      edit: { label: 'Your text for this passage', value: 'carpet' },
    });
    expect(conflictCard(state, 1, idle)).toBeUndefined();
  });

  it('freezes every choice and hand edit while saving, and while a stopped merged text waits', () => {
    // Retry sends the merged text confirmed earlier: a hand edit typed meanwhile would be in no text at all.
    const state = resolveConflict(createReconciliation(base, mine, theirs), 0, { edit: 'carpet' });
    expect(conflictCard(state, 0, idle)?.editable).toBe(true);
    expect(conflictCard(state, 0, { busy: false, pending: true })?.editable).toBe(false);
    expect(conflictCard(state, 0, { busy: true, pending: false })?.editable).toBe(false);
  });

  it('freezes everything, and offers no Confirm, once the document is deleted elsewhere', () => {
    const state = resolveConflict(createReconciliation(base, mine, theirs), 0, { edit: 'carpet' });
    const gone = { busy: false, pending: false, gone: true };
    expect(conflictCard(state, 0, gone)).toMatchObject({ editable: false, edit: { value: 'carpet' } });
    expect(mergeFooter(state, gone)).toEqual({ status: 'Deleted elsewhere: nothing can be saved.' });
  });

  it('keeps its key when a recompute removes a conflict before it, so no card is reused for another passage', () => {
    const two = 'The cat sat on the mat by the door.';
    const mineTwo = 'The dog sat on the rug by the door.';
    let state = createReconciliation(two, mineTwo, 'The fox sat on the sofa by the door.');
    expect(state.conflicts).toHaveLength(2);
    state = resolveConflict(resolveConflict(state, 0, { edit: 'wolf' }), 1, { edit: 'carpet' });
    const keys = [0, 1].map((index) => conflictCard(state, index, idle)?.key);
    expect(new Set(keys).size).toBe(2);
    expect(paragraphs(state)).toHaveLength(1);

    // The other device now agrees with this device on the first passage: its conflict goes, its hand edit is an orphan,
    // and the second conflict is now the first one.
    state = recompute(state, two, mineTwo, 'The dog sat on the sofa by the door.');
    expect(state.orphans).toEqual(['wolf']);
    expect(state.conflicts).toHaveLength(1);
    expect(conflictCard(state, 0, idle)).toMatchObject({ key: keys[1], edit: { value: 'carpet' } });
  });

  it('brings back the text written by hand after another choice', () => {
    let state = createReconciliation(base, mine, theirs);
    const entry = () => state.conflicts[0]!;
    expect(handEditStart(entry())).toEqual({ edit: 'rug' });
    state = resolveConflict(state, 0, 'theirs');
    expect(handEditStart(entry())).toEqual({ edit: 'sofa' });
    state = resolveConflict(state, 0, { edit: 'carpet' });
    state = resolveConflict(state, 0, 'mine');
    expect(handEditStart(entry())).toEqual({ edit: 'carpet' });
  });
});

describe('when the other device writes again', () => {
  it('keeps a choice to check again, and blocks Confirm until it is checked', () => {
    let state = resolveConflict(createReconciliation(base, mine, theirs), 0, { edit: 'carpet' });
    state = recompute(state, base, mine, 'The cat sat on the old sofa.\n\nIt was a quiet day.');
    expect(changedAgain(state)).toBe(true);
    expect(conflictCard(state, 0, idle)).toMatchObject({ recheck: true, resolved: false, keepEarlier: true });
    expect(mergeFooter(state, idle).text).toBeUndefined();
    state = keepEarlierChoice(state, 0);
    expect(mergeFooter(state, idle).text).toBe('The black cat sat on the carpet.\n\nIt was a quiet day.');
  });

  it('keeps a hand edit that lost its passage until the writer dismisses it', () => {
    let state = resolveConflict(createReconciliation(base, mine, theirs), 0, { edit: 'carpet' });
    // The other side now agrees with this device: no conflict is left to hold the hand edit.
    state = recompute(state, base, mine, 'The cat sat on the rug.\n\nIt was a quiet day.');
    expect(state.orphans).toEqual(['carpet']);
    expect(mergeFooter(state, idle)).toEqual({ status: '1 hand edit to look at' });
    state = dismissOrphan(state, 0);
    expect(mergeFooter(state, idle).text).toBe('The black cat sat on the rug.\n\nIt was a quiet day.');
  });
});

describe('paragraphs', () => {
  it('keeps every blank line beyond the one that spaces two paragraphs', () => {
    const text = 'One.\n\nTwo.\n\n\n\nThree.';
    const shown = paragraphs(createReconciliation(text, text, text));
    expect(shown.map(({ runs }) => runs.length)).toEqual([1, 1, 0, 0, 1]);
  });

  it('shows a passage both devices deleted, as a change of both sides', () => {
    const before = 'Keep this. Drop this. Keep that.';
    const after = 'Keep this. Keep that.';
    const [paragraph] = paragraphs(createReconciliation(before, after, after));
    expect(paragraph?.runs).toContainEqual({
      kind: 'change',
      part: expect.objectContaining({ kind: 'both', base: expect.stringContaining('Drop'), text: '' }),
    });
  });

  it('gives the merged text in reading order, with each conflict after its paragraph', () => {
    const shown = paragraphs(createReconciliation(base, mine, theirs));
    expect(shown).toHaveLength(2);
    expect(shown[0]?.conflicts).toEqual([0]);
    expect(shown[0]?.runs.some((run) => run.kind === 'change' && run.part.kind === 'mine')).toBe(true);
    expect(shown[1]).toEqual({ runs: [{ kind: 'text', text: 'It was a quiet day.' }], conflicts: [] });
  });
});

describe('pendingMerge', () => {
  const machine = { status: 'conflict', content: 'mine' } as AutosaveState;
  const session = (state: Partial<SessionState>): SessionState => ({ running: false, texts: [], ...state });
  const merged = { action: 'merge', gone: false } as const;

  it('is the result of a stopped merge, by the action that ran, whatever the text in the field', () => {
    expect(pendingMerge(session({ result: 'merged' }), machine, merged)).toBe('merged');
    // A merge can equal the text in the field: still a merged text to retry or discard.
    expect(pendingMerge(session({ result: 'mine' }), machine, merged)).toBe('mine');
    // A stopped "Keep mine" whose text the writer changed since is still a "Keep mine".
    expect(pendingMerge(session({ result: 'earlier' }), machine, { action: 'keepMine', gone: false })).toBeUndefined();
    expect(pendingMerge(session({ result: 'merged', running: true }), machine, merged)).toBeUndefined();
    expect(pendingMerge(session({}), machine, merged)).toBeUndefined();
  });

  it('is nothing to retry once the document is gone: the merged text is listed with the others', () => {
    expect(pendingMerge(session({ result: 'merged' }), machine, { action: 'merge', gone: true })).toBeUndefined();
  });
});
