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
import type { Entry } from './drafts';

/** How each side is named to the writer, as on the web. */
export const sideNames = { mine: 'This device', theirs: 'Other device' } as const;

/** The choice a conflict's card shows as pressed. */
export type Choice = 'mine' | 'theirs' | 'both' | 'edit';

/** What the card of one conflict shows. */
export interface ConflictCard {
  /**
   * Its React key: the passage of the base it holds, not its index, so that a card (and a focused hand-edit field) is
   * never handed to another passage when a recompute removes a conflict before it.
   */
  key: string;
  title: string;
  /** Whether its choices and its hand edit can be changed: not while saving, nor while a merged text waits. */
  editable: boolean;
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

/** The passage of the base a conflict holds: the base is the one text that never moves between recomputes. */
export const conflictKey = (entry: ConflictEntry): string => `${entry.start}:${entry.end}:${entry.part.base}`;

/** What freezes the screen's choices: a confirmation saving, or a merged text waiting to be retried or discarded. */
export interface ScreenLock {
  busy: boolean;
  /** The document was deleted elsewhere: nothing can be saved, the texts stay readable until the writer leaves. */
  gone?: boolean;
  pending: boolean;
}

export const conflictCard = (
  state: Reconciliation,
  index: number,
  { busy, pending, gone = false }: ScreenLock,
): ConflictCard | undefined => {
  const entry = state.conflicts[index];
  if (entry === undefined) return undefined;
  const { part, resolution } = entry;
  const chosen = choiceOf(resolution);
  const value = resolution === undefined ? undefined : resolutionText(part, resolution);
  return {
    key: conflictKey(entry),
    title: `Conflict ${index + 1} of ${state.conflicts.length}`,
    // A hand edit typed while a merged text waits would not be in it: Retry sends the text confirmed earlier.
    editable: !busy && !pending && !gone,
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

/** One paragraph of the merged text, and the conflicts it holds, whose cards follow it. An empty one is a blank line. */
export interface Paragraph {
  runs: Run[];
  conflicts: number[];
}

/**
 * The merged text in reading order. The screen spaces the paragraphs, so the first blank line after a paragraph is
 * that space; every further one is kept, as an empty paragraph, so that the writer sees what Confirm saves.
 */
export const paragraphs = (state: Reconciliation): Paragraph[] =>
  toParagraphs(state.merge)
    .filter((runs, i, all) => runs.length > 0 || (i > 0 && all[i - 1]?.length === 0))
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
export const mergeFooter = (state: Reconciliation, { busy, pending, gone = false }: ScreenLock): MergeFooter => {
  if (gone) return { status: 'Deleted elsewhere: nothing can be saved.' };
  if (busy) return { status: 'Saving the merged text…' };
  // The merged text's card says what to do: the footer does not repeat it.
  if (pending) return { status: 'Your merged text waits above.' };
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
 * The merged text of a merge that stopped (the other device wrote again, a request failed), until the writer retries or
 * discards it. Told from a stopped "Keep mine" by the action that ran, never by comparing texts: the writer types after
 * a "Keep mine", and a merge can equal the text in the field. Once the document is gone, nothing can be retried: the
 * merged text is listed with the other texts (see `heldTexts`).
 */
export const pendingMerge = (
  session: SessionState,
  machine: AutosaveState,
  { action, gone }: Pick<Entry, 'action'> & { gone: boolean },
): string | undefined => {
  const { running, result } = session;
  if (running || result === undefined || action !== 'merge' || gone || machine.status !== 'conflict') return undefined;
  return result;
};
