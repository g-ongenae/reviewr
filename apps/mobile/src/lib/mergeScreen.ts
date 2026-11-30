import type { ConflictResolution } from '@reviewr/merge';
import {
  handWritten,
  isResolved,
  resolutionText,
  resolvedText,
  toParagraphs,
  type ConflictEntry,
  type Reconciliation,
  type Run,
  type SessionState,
} from '@reviewr/reconcile';
import type { AutosaveState } from '@reviewr/autosave';

/** How each side is named to the writer, as on the web. */
export const sideNames = { mine: 'This device', theirs: 'Other device' } as const;

/** The choice a conflict's card shows as pressed. */
export type Choice = 'mine' | 'theirs' | 'both' | 'edit';

/** What the card of one conflict shows. */
export interface ConflictCard {
  title: string;
  resolved: boolean;
  /** The other device changed this passage again after the writer resolved it. */
  recheck: boolean;
  chosen?: Choice;
  /** The field for a text written by hand: for "Keep both" (to fix where they meet) and "Edit by hand". */
  edit?: { label: string; value: string };
  /** "Keep my earlier choice" is offered: a passage changed again, with a choice to keep. */
  keepEarlier: boolean;
}

const choiceOf = (resolution: ConflictResolution | undefined): Choice | undefined =>
  typeof resolution === 'object' ? 'edit' : resolution;

export const conflictCard = (state: Reconciliation, index: number): ConflictCard | undefined => {
  const entry = state.conflicts[index];
  if (entry === undefined) return undefined;
  const { part, resolution } = entry;
  const chosen = choiceOf(resolution);
  const value = resolution === undefined ? undefined : resolutionText(part, resolution);
  return {
    title: `Conflict ${index + 1} of ${state.conflicts.length}`,
    resolved: isResolved(entry),
    recheck: entry.recheck,
    chosen,
    edit:
      value !== undefined && (chosen === 'both' || chosen === 'edit')
        ? {
            label:
              chosen === 'both'
                ? 'Both texts, joined exactly as written. Add a space or a line break where they meet if needed.'
                : 'Your text for this passage',
            value,
          }
        : undefined,
    keepEarlier: entry.recheck && resolution !== undefined,
  };
};

/**
 * The resolution "Edit by hand" starts from: the text last written by hand for this passage, else the text chosen so
 * far, else this device's text.
 */
export const handEditStart = (entry: ConflictEntry): ConflictResolution => {
  const current = entry.resolution === undefined ? undefined : resolutionText(entry.part, entry.resolution);
  return { edit: handWritten(entry) ?? current ?? entry.part.mine };
};

/** One paragraph of the merged text, and the conflicts it holds, whose cards follow it. */
export interface Paragraph {
  runs: Run[];
  conflicts: number[];
}

/** The merged text in reading order. Blank lines are left out: the screen spaces the paragraphs. */
export const paragraphs = (state: Reconciliation): Paragraph[] =>
  toParagraphs(state.merge)
    .filter((runs) => runs.length > 0)
    .map((runs) => ({ runs, conflicts: runs.flatMap((run) => (run.kind === 'conflict' ? [run.index] : [])) }));

/** The other device changed the text again while the screen was open: some choices need another look. */
export const changedAgain = (state: Reconciliation): boolean =>
  state.lostChoices > 0 || state.conflicts.some((entry) => entry.recheck);

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What the bottom of the screen says, and whether Confirm is offered, with the text it confirms. */
export interface MergeFooter {
  status: string;
  /** The merged text to confirm, when Confirm is offered. */
  text?: string;
}

/**
 * Confirm is offered only when every conflict is resolved, every orphaned hand edit was looked at, nothing is being
 * saved, and no merged text that stopped earlier waits to be retried or discarded (a new confirmation would replace it).
 */
export const mergeFooter = (
  state: Reconciliation,
  { busy, pending }: { busy: boolean; pending: boolean },
): MergeFooter => {
  if (busy) return { status: 'Saving the merged text…' };
  if (pending) return { status: 'Retry or discard your merged text first.' };
  const text = resolvedText(state);
  if (text !== undefined) {
    return {
      status:
        state.conflicts.length === 0
          ? 'No overlapping changes: check the text, then confirm.'
          : 'Everything is resolved.',
      text,
    };
  }
  const open = state.conflicts.filter((entry) => !isResolved(entry)).length;
  const left = [
    open > 0 ? count(open, 'conflict', 'conflicts') : undefined,
    state.orphans.length > 0 ? count(state.orphans.length, 'hand edit', 'hand edits') : undefined,
  ].filter((part) => part !== undefined);
  return { status: `${left.join(' and ')} to look at` };
};

/**
 * The merged text of a confirmation that stopped (the other device wrote again, a request failed), until the writer
 * retries or discards it. A stopped "Keep mine" holds the text already in the text field: nothing to show then.
 */
export const pendingMerge = (session: SessionState, machine: AutosaveState): string | undefined => {
  const { running, result } = session;
  if (running || result === undefined || machine.status !== 'conflict' || result === machine.content) return undefined;
  return result;
};
