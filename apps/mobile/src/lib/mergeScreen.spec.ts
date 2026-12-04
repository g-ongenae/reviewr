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
      status: 'Retry or discard your merged text first.',
    });
  });
});

describe('conflictCard', () => {
  it('shows the choice made, and a field for "Keep both" and "Edit by hand"', () => {
    let state = createReconciliation(base, mine, theirs);
    expect(conflictCard(state, 0)).toEqual({
      title: 'Conflict 1 of 1',
      resolved: false,
      recheck: false,
      chosen: undefined,
      edit: undefined,
      keepEarlier: false,
    });
    state = resolveConflict(state, 0, 'mine');
    expect(conflictCard(state, 0)).toMatchObject({ resolved: true, chosen: 'mine', edit: undefined });
    state = resolveConflict(state, 0, 'both');
    expect(conflictCard(state, 0)?.edit?.value).toBe('rugsofa');
    state = resolveConflict(state, 0, { edit: 'carpet' });
    expect(conflictCard(state, 0)).toMatchObject({
      chosen: 'edit',
      edit: { label: 'Your text for this passage', value: 'carpet' },
    });
    expect(conflictCard(state, 1)).toBeUndefined();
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
    expect(conflictCard(state, 0)).toMatchObject({ recheck: true, resolved: false, keepEarlier: true });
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

  it('is the merged text of a stopped merge, not the text of a stopped "Keep mine"', () => {
    expect(pendingMerge(session({ result: 'merged' }), machine)).toBe('merged');
    expect(pendingMerge(session({ result: 'mine' }), machine)).toBeUndefined();
    expect(pendingMerge(session({ result: 'merged', running: true }), machine)).toBeUndefined();
    expect(pendingMerge(session({}), machine)).toBeUndefined();
  });
});
