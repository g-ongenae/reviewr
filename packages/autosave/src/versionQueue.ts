/**
 * The queue of versions saved while the server is unreachable: each "Save version" is queued at the click with the
 * text on screen, and `run` creates the waiting versions in order, one request at a time.
 *
 * Framework-free, as the autosave machine: it is given the two requests it sends and the key generator. Its state is
 * plain data, so that it can be kept in the local buffer later.
 */
import type { Draft, SaveDraft, SaveResult } from './autosave.js';

/** A `POST /documents/:id/revisions` request: makes the draft of `draftVersion` a version. */
export interface VersionRequest {
  name?: string;
  draftVersion: number;
  /** The head revision the draft is based on; 0 for a document without a revision yet. */
  baseRevision: number;
  idempotencyKey: string;
}

/** What a `createVersion` call can answer. A rejected promise counts as `failed`. */
export type VersionResult =
  /**
   * The draft's text is in the history: `revision` holds it (`savedRevision`), `head` is the document's head now and
   * `draft` its draft now. After a request sent again, that draft may be another device's.
   */
  | { kind: 'created'; revision?: number; head: number; draft: Draft }
  /** 409 `draft_conflict`: the draft moved since `draftVersion`. `server` is the server's draft. */
  | { kind: 'conflict'; server: Draft }
  /** 409 `stale_revision`: the head moved since `baseRevision`; `head` is the server's head. */
  | { kind: 'stale'; head: number }
  /** Unreachable, 5xx: the answer may be lost. The request is sent again as it was. */
  | { kind: 'failed'; error: unknown }
  /** Refused for good (too large…); `permanent` when the document is gone. */
  | { kind: 'rejected'; error: unknown; permanent: boolean };

/** Sends a version request. It is never called again before the previous call settles. */
export type CreateVersion = (request: VersionRequest) => Promise<VersionResult>;

/** A new idempotency key, a UUID. */
export type NewKey = () => string;

/** A version waiting for the server. `sent` is its version request whose answer was lost: it is sent again as is. */
export interface WaitingVersion {
  id: string;
  text: string;
  name?: string;
  key: string;
  sent?: VersionRequest;
}

/** Why a version is held: another device's draft (`conflict`), refused by the server (`refused`), document gone. */
export type HoldReason = 'conflict' | 'refused' | 'deleted';

/** A version that will not be created. It stays until `discard`. */
export interface HeldVersion {
  id: string;
  text: string;
  name?: string;
  reason: HoldReason;
}

/** The queue's state: the same object until something changes. */
export interface VersionQueueState {
  /** In the order of the clicks. */
  readonly waiting: readonly WaitingVersion[];
  readonly held: readonly HeldVersion[];
}

/** What the server confirmed: the draft this device holds there, and the head revision. */
export interface Confirmed {
  draft: Draft;
  head: number;
}

/**
 * How a run ended: every version created or held (`done`); a temporary failure, the versions left wait (`failed`);
 * another device's draft (`conflict`) or a deleted document (`deleted`), every version left is held.
 */
export type RunOutcome =
  | { kind: 'done' }
  | { kind: 'failed'; error: unknown }
  | { kind: 'conflict'; server: Draft }
  | { kind: 'deleted'; error: unknown };

/** A run's outcome, and the last state the server confirmed, for the caller to go on from. */
export type RunResult = RunOutcome & { confirmed: Confirmed };

/** What the queue is given. */
export interface VersionQueueOptions {
  /** Saves a text as the draft: the autosave machine's `save`. */
  saveDraft: SaveDraft;
  createVersion: CreateVersion;
  newKey: NewKey;
  /** The state to start from. */
  initial?: VersionQueueState;
}

/** The queue of one document. */
export interface VersionQueue {
  /** Queues a version of `text`, at the click. The same text as the last waiting one, not sent yet, is that version. */
  enqueue(text: string, name?: string): void;
  /** Creates the waiting versions in order, from `from`. A call during a run answers that run. Never rejects. */
  run(from: Confirmed): Promise<RunResult>;
  /** Drops a held version. */
  discard(id: string): void;
  /**
   * Holds every waiting version for `reason`: the caller stopped on another device's draft or a deleted document by a
   * path of its own. Ignored during a run, which decides for the versions it sends.
   */
  holdAll(reason: 'conflict' | 'deleted'): void;
  getSnapshot(): VersionQueueState;
  /** Calls `listener` after every change. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
}

/** A step that did not succeed. */
type Failure = Exclude<SaveResult, { kind: 'saved' }> | Exclude<VersionResult, { kind: 'created' }>;

/** A version request refused because the draft's counter or the head moved. */
type Moved = Extract<VersionResult, { kind: 'stale' | 'conflict' }>;

/** Retries of one version within a run, when the draft's counter or the head moved under a text of this device. */
const maxMoves: number = 3;

/** Calls a request: a rejection or a synchronous throw is a failure. */
const attempt = async <T>(call: () => Promise<T>): Promise<T | { kind: 'failed'; error: unknown }> => {
  try {
    const answer: T = await call();

    return answer;
  } catch (error) {
    return { kind: 'failed', error };
  }
};

/** A blank name is no name. */
const nameOf = (name: string | undefined): string | undefined => (name?.trim() === '' ? undefined : name);

/**
 * What to send next after the version request was refused on a moved head (`stale`) or on a moved draft that may be
 * written over: the same request on the new head, or on the new counter when the draft still holds the version's text;
 * otherwise (the text the run started from) the version's text saved again as the draft on the server's counter.
 * `key` is the new key.
 */
const retryOf = (result: Moved, text: string, request: VersionRequest, key: string): VersionRequest | number => {
  if (result.kind === 'stale') {
    return { ...request, baseRevision: result.head, idempotencyKey: key };
  }
  if (result.server.content === text) {
    // Only the counter moved: the draft still holds the text of this version.
    return { ...request, draftVersion: result.server.draftVersion, idempotencyKey: key };
  }

  return result.server.draftVersion;
};

/**
 * Creates the queue of a document's versions, in memory.
 *
 * For each waiting version, in order: its text is saved as the draft, then that draft is made a version, with the
 * version's key. A version request whose answer was lost is sent again as it was, key included, so the server answers
 * the revision it made, if any. A draft holding any other text than the version's or the one the run started from holds
 * every waiting version: no queued text is ever written over it.
 */
export const createVersionQueue = (options: VersionQueueOptions): VersionQueue => {
  let state: VersionQueueState = options.initial ?? { waiting: [], held: [] };
  const listeners: Set<() => void> = new Set();
  /** The version whose requests are on their way: its name can no longer change. */
  let active: string | undefined;
  let running: Promise<RunResult> | undefined;

  /** Replaces the state and tells the listeners. */
  const set = (next: VersionQueueState): void => {
    state = next;
    for (const listener of [...listeners]) {
      listener();
    }
  };

  /** Changes the waiting version `id`. */
  const update = (id: string, change: Partial<WaitingVersion>): void => {
    set({
      ...state,
      waiting: state.waiting.map((version) => (version.id === id ? { ...version, ...change } : version)),
    });
  };

  /** Moves `versions` from the waiting ones to the held ones. */
  const hold = (versions: readonly WaitingVersion[], reason: HoldReason): void => {
    const ids: Set<string> = new Set(versions.map((version) => version.id));
    set({
      waiting: state.waiting.filter((version) => !ids.has(version.id)),
      held: [...state.held, ...versions.map(({ id, text, name }) => ({ id, text, name, reason }))],
    });
  };

  /** Creates the waiting versions, in order, until one stops the run. */
  const runQueue = async (from: Confirmed): Promise<RunResult> => {
    let confirmed: Confirmed = from;
    /** The run ends on `outcome`. */
    const end = (outcome: RunOutcome): RunResult => ({ ...outcome, confirmed });
    /**
     * A draft that may be written over: the text the run started from, which the caller vouches for. A later version's
     * text says what this device wants to save, not who wrote the server's draft.
     */
    const ours = (server: Draft): boolean => server.content === from.draft.content;
    /**
     * Where a step that did not succeed leaves the run: ended (a failure, a deleted document, another device's draft,
     * which holds every waiting version), `held` (a refused text: the next version goes on) or undefined (a draft or a
     * head moved under a text of this device: the version is sent again).
     */
    const stopOn = (version: WaitingVersion, result: Failure): RunResult | 'held' | undefined => {
      if (result.kind === 'failed') {
        return end(result);
      }
      if (result.kind === 'rejected') {
        hold(result.permanent ? state.waiting : [version], result.permanent ? 'deleted' : 'refused');

        return result.permanent ? end({ kind: 'deleted', error: result.error }) : 'held';
      }
      if (result.kind === 'conflict' && result.server.content !== version.text && !ours(result.server)) {
        hold(state.waiting, 'conflict');

        return end({ kind: 'conflict', server: result.server });
      }

      return undefined;
    };
    const tooManyMoves: RunOutcome = {
      kind: 'failed',
      error: new Error('The draft kept moving while the version was saved'),
    };

    for (let version = state.waiting[0]; version !== undefined; version = state.waiting[0]) {
      active = version.id;
      let request: VersionRequest | undefined = version.sent;
      let draftVersion: number = confirmed.draft.draftVersion;
      let moves: number = 0;
      while (true) {
        if (request === undefined) {
          const draft: Draft = { content: version.text, draftVersion };
          const answer = await attempt(async () => options.saveDraft(draft));
          // A draft save answered with another text than the one sent is another device's draft.
          const saved: SaveResult =
            answer.kind === 'saved' && answer.content !== undefined && answer.content !== version.text
              ? { kind: 'conflict', server: { content: answer.content, draftVersion: answer.draftVersion } }
              : answer;
          if (saved.kind !== 'saved') {
            const stop: RunResult | 'held' | undefined = stopOn(version, saved);
            if (stop === 'held') {
              break;
            }
            if (stop !== undefined) {
              return stop;
            }
            // A draft-save conflict holds the text the run started from: the version's text is saved over it.
            if (saved.kind === 'conflict') {
              draftVersion = saved.server.draftVersion;
              confirmed = { ...confirmed, draft: saved.server };
            }
            if (++moves > maxMoves) {
              return end(tooManyMoves);
            }
            continue;
          }
          draftVersion = saved.draftVersion;
          confirmed = { ...confirmed, draft: { content: version.text, draftVersion } };
          request = { name: version.name, draftVersion, baseRevision: confirmed.head, idempotencyKey: version.key };
        }

        // Kept before it leaves, so that a snapshot taken at any moment sends it again as it was.
        const sent: VersionRequest = request;
        update(version.id, { sent });
        const result = await attempt(async () => options.createVersion(sent));
        if (result.kind === 'created') {
          const created: string = version.id;
          set({ ...state, waiting: state.waiting.filter((waiting) => waiting.id !== created) });
          confirmed = { ...confirmed, head: result.head };
          // The draft the server answered: after a request sent again, it may be another device's by now.
          if (result.draft.content !== version.text && !ours(result.draft)) {
            hold(state.waiting, 'conflict');

            return end({ kind: 'conflict', server: result.draft });
          }
          confirmed = { ...confirmed, draft: result.draft };
          break;
        }
        const stop: RunResult | 'held' | undefined = stopOn(version, result);
        if (stop === 'held') {
          break;
        }
        if (stop !== undefined) {
          return stop;
        }
        // `stopOn` ended every failure and refusal: only a moved draft or head of this device is left.
        const moved: Moved = result as Moved;
        // What the server reported is recorded first, so that the caller goes on from it whatever comes next.
        if (moved.kind === 'stale') {
          confirmed = { ...confirmed, head: moved.head };
        } else {
          confirmed = { ...confirmed, draft: moved.server };
        }
        // A refusal records nothing: whatever is sent next is another request, with a new key.
        const key: string = options.newKey();
        update(version.id, { key, sent: undefined });
        version = { ...version, key };
        if (++moves > maxMoves) {
          return end(tooManyMoves);
        }
        const next: VersionRequest | number = retryOf(moved, version.text, request, key);
        if (typeof next === 'number') {
          draftVersion = next;
          request = undefined;
        } else {
          request = next;
        }
      }
    }

    return end({ kind: 'done' });
  };

  /** Queues a version, or names the last one when it has the same text and was not sent yet. */
  const enqueue = (text: string, name?: string): void => {
    const last: WaitingVersion | undefined = state.waiting.at(state.waiting.length - 1);
    const named: string | undefined = nameOf(name);
    if (last?.text === text && last.sent === undefined && last.id !== active) {
      if (named !== undefined) {
        update(last.id, { name: named });
      }

      return;
    }
    const key: string = options.newKey();
    set({ ...state, waiting: [...state.waiting, { id: key, text, name: named, key }] });
  };

  /** Runs the queue, or answers the run in progress. */
  const run = async (from: Confirmed): Promise<RunResult> => {
    // Started on the next microtask: a request that calls `run` again synchronously finds this run in progress.
    running ??= Promise.resolve(from)
      .then(runQueue)
      .finally(() => {
        running = undefined;
        active = undefined;
      });

    return running;
  };

  /** Drops the held version `id`. */
  const discard = (id: string): void => {
    if (state.held.some((version) => version.id === id)) {
      set({ ...state, held: state.held.filter((version) => version.id !== id) });
    }
  };

  /** Holds every waiting version, outside a run. */
  const holdAll = (reason: 'conflict' | 'deleted'): void => {
    if (running === undefined && state.waiting.length > 0) {
      hold(state.waiting, reason);
    }
  };

  /** Adds a listener. */
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);

    return () => {
      listeners.delete(listener);
    };
  };

  /** The current state. */
  const getSnapshot = (): VersionQueueState => state;

  return { enqueue, run, discard, holdAll, getSnapshot, subscribe };
};
