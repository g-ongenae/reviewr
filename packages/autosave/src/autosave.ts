/**
 * The autosave state machine: it sends the text being written as the document's draft, one request at a time.
 *
 * It is framework-free on purpose. It knows nothing about HTTP, React or storage: it is given a `save` function and
 * timers, and exposes `edit`, `flush`, `resolve`, `dispose` and an observable state.
 */
import type { VersionQueue } from './versionQueue.js';

/** A draft as the server knows it: its content and the counter used to detect concurrent writes. */
export interface Draft {
  content: string;
  draftVersion: number;
}

/** What a `save` call can answer. A rejected promise counts as `failed`. */
export type SaveResult =
  /**
   * The draft was saved; `draftVersion` is the server's new version, the base of the next save. `content`, when given,
   * is the text the server saved instead of the one sent (a document's creation is always sent again with its first
   * text): it becomes the base, and the local text is sent on it.
   */
  | { kind: 'saved'; draftVersion: number; content?: string }
  /** The `draftVersion` sent was stale: someone else saved meanwhile. `server` is the server's current draft. */
  | { kind: 'conflict'; server: Draft }
  /** The request failed (network error, 5xx…). The text is kept and sent again later. */
  | { kind: 'failed'; error: unknown }
  /**
   * The server refused this draft: sending it again cannot help. When `permanent` (the document was deleted), nothing is
   * ever sent again; otherwise (too large, invalid) a changed text is sent, never the refused one.
   */
  | { kind: 'rejected'; error: unknown; permanent: boolean };

/**
 * Saves `content` as the draft, based on `draftVersion` (the version the content was written from). It is never
 * called again before the previous call settles.
 */
export type SaveDraft = (draft: Draft) => Promise<SaveResult>;

/** The timers the machine runs on. Defaults to the global `setTimeout`/`clearTimeout`. */
export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface AutosaveOptions {
  /** The server's draft the editor was opened on. */
  base: Draft;
  save: SaveDraft;
  /** How long to wait after the last edit before saving, in milliseconds. Defaults to 1000. */
  debounceMs?: number;
  /** Delay before the `attempt`-th retry after a failure (1 for the first), in milliseconds. Defaults to 1s, 2s, 4s… up to 30s. */
  retryDelayMs?: (attempt: number) => number;
  timers?: Timers;
  /**
   * The queue of versions saved while the server is unreachable, and the document's head revision when the editor was
   * opened. The machine runs the queue as its own write, from its base and the head, before it saves the local text.
   */
  versions?: { queue: VersionQueue; head: number };
}

interface CommonState {
  /** The latest text written locally, saved or not. */
  content: string;
  /** The last draft the server confirmed: what the local text is based on. */
  base: Draft;
  /**
   * With a queue only: the versions still waiting for the server, and the head revision the machine last knew of (a
   * run that creates a version moves it). While a version waits, the status is never `saved`.
   */
  versions?: { waiting: number; head: number };
}

/**
 * What the UI shows, in order of precedence:
 *
 * - `rejected`: the server refused the draft. The text is kept. Nothing is sent again if `permanent`; otherwise the
 *   refused text is never sent again, and a changed text (even one typed while the refused request was in flight) is
 *   saved as usual.
 * - `conflict`: the server's draft moved under the local text. Nothing is sent until `resolve` is called. A server
 *   draft that is still the local text's `base` with a newer counter (a version save moved it) is no conflict: the
 *   local text is sent again on that counter.
 * - `retrying`: the last request failed. The text is kept and sent again after a backoff (a retry may be in flight).
 *   It stays so even if the text is edited back to `base`: the failed write may have reached the server.
 * - `saving`: a request is in flight. Text typed meanwhile is sent right after it.
 * - `unsaved`: the text differs from the server's draft, and a save is scheduled.
 * - `saved`: the server's draft is the local text.
 */
export type AutosaveState = CommonState &
  (
    | { status: 'saved' }
    | { status: 'unsaved' }
    | { status: 'saving' }
    | { status: 'retrying'; error: unknown; attempt: number }
    | { status: 'conflict'; server: Draft }
    | { status: 'rejected'; error: unknown; permanent: boolean }
  );

/** How a `flush` ended. */
export type FlushOutcome = 'saved' | 'failed' | 'conflict' | 'rejected' | 'disposed';

export interface Autosave {
  /** Records the latest text and schedules a save. Never throws. */
  edit(content: string): void;
  /**
   * Saves now, without waiting for the debounce. Settles when everything edited up to this call is saved, or when a
   * request fails, hits a conflict or is rejected, or the machine is disposed. Never rejects.
   */
  flush(): Promise<FlushOutcome>;
  /**
   * Leaves the conflict state with the reconciled `content`, based on `confirmed`: a draft the server confirmed, content
   * and version together (from the conflict, or read since), and saves it unless it is that draft. Ignored outside the
   * conflict state.
   */
  resolve(content: string, confirmed: Draft): void;
  /**
   * Tells the machine about a draft the server confirmed elsewhere (a fresh read, a version save). Not newer than
   * `base`: ignored. On a `saved` machine with nothing pending: it replaces the text. Otherwise it is kept and
   * reconciled as soon as no answer is pending: holding one of this machine's texts (the local text, the base, a text
   * it sent), it becomes the base and local edits are sent on it; holding another text, it is a conflict, and the
   * local text stays. Never "saved" for a text older than it. In conflict, a draft newer than the server's that does
   * not hold the local text becomes the server's draft of the conflict. With `keepText`, the local text is never
   * replaced, even with nothing pending: a draft holding another text is a conflict (for a draft that moved under a
   * text the writer asked to keep, as with "Save version").
   */
  refresh(confirmed: Draft, keepText?: boolean): void;
  /** The current state; the same object until something changes, as `useSyncExternalStore` requires. */
  getSnapshot(): AutosaveState;
  /** Calls `listener` after every state change. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /** Cancels the timers, ignores the response in flight and settles pending flushes as `disposed`. */
  dispose(): void;
}

/**
 * A short stand-in for a text: its length and a 53-bit hash of its characters (cyrb53). Two different texts with
 * the same fingerprint are treated as the same text. For refused texts this errs on the safe side: such a text is
 * shown as refused without having been sent, it stays on screen, and a later edit whose fingerprint was not refused
 * is saved as usual.
 */
const fingerprint = (text: string): string => {
  let high = 0xdeadbeef;
  let low = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    high = Math.imul(high ^ code, 2654435761);
    low = Math.imul(low ^ code, 1597334677);
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);

  return `${text.length}:${(4294967296 * (2097151 & low) + (high >>> 0)).toString(36)}`;
};

const defaultRetryDelayMs = (attempt: number) => Math.min(1000 * 2 ** (attempt - 1), 30_000);

const globalTimers: Timers = {
  // Looked up on each call, so fake timers installed after the machine was created still apply.
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

const sameState = (a: AutosaveState, b: AutosaveState): boolean => {
  if (a.status !== b.status || a.content !== b.content || a.base !== b.base) return false;
  if (a.versions?.waiting !== b.versions?.waiting || a.versions?.head !== b.versions?.head) return false;
  if (a.status === 'retrying' && b.status === 'retrying') return a.error === b.error && a.attempt === b.attempt;
  if (a.status === 'conflict' && b.status === 'conflict') return a.server === b.server;
  if (a.status === 'rejected' && b.status === 'rejected') return a.error === b.error && a.permanent === b.permanent;
  return true;
};

export const createAutosave = (options: AutosaveOptions): Autosave => {
  const { save, debounceMs = 1000, retryDelayMs = defaultRetryDelayMs, timers = globalTimers } = options;

  const queue = options.versions?.queue;
  /** The head revision, as the queue's runs confirmed it. */
  let head = options.versions?.head ?? 0;
  let base = options.base;
  let content = base.content;
  /** Incremented on every edit, so a flush knows which edits it waits for. */
  let editSeq = 0;
  /** Edits up to this number are saved on the server. */
  let savedSeq = 0;
  let inFlight = false;
  let timer: unknown;
  let failures = 0;
  /**
   * A draft save failed, so whether the server holds `base` or what was sent (`unknownText`) is unknown. Until an answer
   * or a newer confirmed draft says what the server holds, text equal to `base` is not known to be saved. A failed run
   * of the queue leaves `uncertain` false, as the queue settles its own lost writes when it runs again, but its first
   * waiting version's text becomes `unknownText`: its draft save may have landed, and a read may bring it back.
   */
  let uncertain = false;
  let unknownText: string | undefined;
  let lastError: unknown;
  /** The server's draft while in conflict. */
  let server: Draft | undefined;
  /**
   * The texts the server refused, remembered after the writer moved on: none is ever sent again (and nothing is,
   * after a `permanent` refusal). Only their fingerprints are kept: a refused text can be a whole document, and a
   * writer correcting it bit by bit would otherwise leave every refused copy in memory. `refusal` is the last
   * refusal, which the state shows; `rejected` says whether the machine shows it, that is whether the local text is
   * a refused one.
   */
  const refused = new Set<string>();
  const isRefused = (text: string): boolean => refused.size > 0 && refused.has(fingerprint(text));
  let refusal: { error: unknown; permanent: boolean } | undefined;
  let rejected = false;
  /**
   * The newest confirmed draft the machine was told about (a read, a 409) and has not reconciled yet: it may be older
   * or newer than the answer of a request in flight, so it waits for that answer. `reconcile` consumes it.
   */
  let later: Draft | undefined;
  let disposed = false;
  const flushes: { seq: number; settle: (outcome: FlushOutcome) => void }[] = [];
  const listeners = new Set<() => void>();

  /** The number of versions waiting in the queue. */
  const waiting = () => queue?.getSnapshot().waiting.length ?? 0;
  /** Whether the local text still has to be sent for the server to hold it, or versions wait. */
  const needsSave = () => uncertain || content !== base.content || waiting() > 0;
  /**
   * Whether the next write is a run of the queue: versions wait, the machine is not stopped, and no draft save of its
   * own is unknown (the queue would take that text for another device's: the draft save goes first and settles it).
   */
  const runsVersions = () =>
    waiting() > 0 && !inFlight && server === undefined && !uncertain && refusal?.permanent !== true;
  /** The write in flight is a run or a fence (below), which a refusal of the local text does not govern. */
  let bypassing = false;
  /** The next draft save is a fence. */
  let fencing = false;
  /**
   * Whether the next write is a fence: versions wait behind a draft save of this machine whose outcome is unknown, and
   * the local text is refused, so it cannot be sent again to settle it. The base's text is sent on the base's counter
   * instead: it lands as a new counter, or its 409 says what the server holds.
   */
  const fences = () =>
    uncertain &&
    waiting() > 0 &&
    !inFlight &&
    server === undefined &&
    refusal !== undefined &&
    !refusal.permanent &&
    isRefused(content) &&
    // A refused fence is not sent again: the versions wait.
    !isRefused(base.content);
  /** What the next write is: a run of the queue, a fence, or the local text (undefined). */
  const nextWrite = (): 'run' | 'fence' | undefined => {
    if (runsVersions()) return 'run';
    return fences() ? 'fence' : undefined;
  };

  const computeState = (): AutosaveState => {
    const common: CommonState =
      queue === undefined ? { content, base } : { content, base, versions: { waiting: waiting(), head } };
    if (rejected && refusal !== undefined) {
      return { ...common, status: 'rejected', error: refusal.error, permanent: refusal.permanent };
    }
    if (server !== undefined) return { ...common, status: 'conflict', server };
    if (failures > 0) return { ...common, status: 'retrying', error: lastError, attempt: failures };
    if (inFlight) return { ...common, status: 'saving' };
    if (needsSave()) return { ...common, status: 'unsaved' };
    return { ...common, status: 'saved' };
  };

  let snapshot = computeState();

  const update = () => {
    const next = computeState();
    if (sameState(snapshot, next)) return;
    snapshot = next;
    for (const listener of [...listeners]) {
      // A listener may dispose the machine: the ones after it must not run.
      if (disposed) return;
      listener();
    }
  };

  const settleFlushes = (outcome: FlushOutcome, all: boolean) => {
    for (let i = flushes.length - 1; i >= 0; i--) {
      const flush = flushes[i];
      if (flush !== undefined && (all || flush.seq <= savedSeq)) {
        flushes.splice(i, 1);
        flush.settle(outcome);
      }
    }
  };

  const clearTimer = () => {
    if (timer === undefined) return;
    timers.clearTimeout(timer);
    timer = undefined;
  };

  const schedule = (ms: number) => {
    clearTimer();
    timer = timers.setTimeout(() => {
      timer = undefined;
      advance('now');
    }, ms);
  };

  /** Keeps a confirmed draft for `reconcile`, if it is newer than the base and than the one already kept. */
  const keep = (confirmed: Draft) => {
    if (confirmed.draftVersion <= base.draftVersion) return;
    if (later === undefined || confirmed.draftVersion > later.draftVersion) later = confirmed;
  };

  /**
   * Consumes `later`, once no answer is pending. Not newer than the base: forgotten. Holding a text of this machine
   * (the local text, the base, the text just sent or whose save is unknown): it becomes the base, and the local text
   * is sent on it if it differs. Another text: another device wrote it, so it is a conflict, and the local text stays.
   */
  const reconcile = (sent?: string) => {
    const confirmed = later;
    later = undefined;
    if (confirmed === undefined || confirmed.draftVersion <= base.draftVersion) return;
    const ours = [content, base.content, sent, unknownText];
    if (ours.includes(confirmed.content)) {
      base = confirmed;
      uncertain = false;
      unknownText = undefined;
      failures = 0;
      lastError = undefined;
    } else {
      server = confirmed;
    }
  };

  /** A refusal that is not permanent stops showing once the local text is no longer a refused one. */
  const clearRefusal = () => {
    if (rejected && refusal !== undefined && !refusal.permanent && !isRefused(content)) rejected = false;
  };

  /**
   * Stopped on another device's draft or a deleted document: no waiting version may be written over what the writer
   * reconciles next. Outside a write only, so that a run decides for the versions it sends.
   */
  const holdIfStopped = () => {
    if (inFlight || waiting() === 0) return;
    if (server !== undefined) queue?.holdAll('conflict');
    else if (refusal?.permanent === true) queue?.holdAll('deleted');
  };

  /** Sends the next write: a run of the queue, a fence, or the local text as the draft. */
  const send = (write: 'run' | 'fence' | undefined) => {
    fencing = write === 'fence';
    bypassing = write !== undefined;
    if (write === 'run' && queue !== undefined) void runQueue(queue);
    else void request({ content: fencing ? base.content : content, draftVersion: base.draftVersion }, editSeq);
  };

  /**
   * The one place that decides what comes next, and the only one that calls the text saved. `now` sends at once,
   * `debounce` (re)starts the debounce, `keep` leaves a pending timer as it is.
   *
   * Invariant: the status is `saved` only when the local text is the text of the newest confirmed draft the machine
   * has been given. So `later` is reconciled first, and nothing is called saved while an answer is pending.
   */
  const advance = (mode: 'now' | 'debounce' | 'keep') => {
    if (disposed) return;
    if (!inFlight && server === undefined) reconcile();
    clearRefusal();
    holdIfStopped();
    // A refused local text does not stop the versions, nor a run in flight.
    const write = nextWrite();

    if (rejected && write === undefined && !(inFlight && bypassing)) {
      clearTimer();
      settleFlushes('rejected', true);
    } else if (server !== undefined) {
      clearTimer();
      settleFlushes('conflict', true);
    } else if (inFlight) {
      // The text is sent after the answer.
    } else if (!needsSave()) {
      clearTimer();
      savedSeq = editSeq;
      failures = 0;
      lastError = undefined;
      settleFlushes('saved', false);
    } else if (write === undefined && refusal !== undefined && (refusal.permanent || isRefused(content))) {
      clearTimer();
      rejected = true;
      settleFlushes('rejected', true);
    } else if (mode === 'now') {
      clearTimer();
      inFlight = true;
      send(write);
    } else if (mode === 'debounce' || timer === undefined) {
      // Also replaces a pending retry: a new edit retries earlier than the backoff would.
      schedule(debounceMs);
    }
    update();
  };

  const settle = (sent: Draft, seq: number, result: SaveResult, fence: boolean) => {
    switch (result.kind) {
      case 'saved': {
        const saved = result.content ?? sent.content;
        base = { content: saved, draftVersion: result.draftVersion };
        uncertain = false;
        unknownText = undefined;
        failures = 0;
        lastError = undefined;
        // A read kept meanwhile may hold the text sent (when the server saved another one): it is this machine's.
        reconcile(sent.content);
        // Another text saved than the one sent: the edits it carried are not saved yet. Nor is anything while versions wait.
        if (server === undefined && saved === sent.content && waiting() === 0) {
          savedSeq = Math.max(savedSeq, seq);
          settleFlushes('saved', false);
        }
        // Text typed during the request goes right away, based on the version it returned.
        advance('now');
        return;
      }
      case 'conflict':
        // The text sent did not land: the server holds `result.server`, or a newer draft read meanwhile. That draft may
        // be a text of this machine whose answer was lost (`unknownText`): then it is the base, not a conflict.
        uncertain = false;
        failures = 0;
        lastError = undefined;
        keep(result.server);
        reconcile(sent.content);
        unknownText = undefined;
        // A conflict a fence met is shown over the old refusal of the local text.
        if (fence && server !== undefined) rejected = false;
        advance('now');
        return;
      case 'failed':
        failures++;
        uncertain = true;
        // A fence sends the base's text, which is already this machine's: the text it settles stays the unknown one.
        if (!fence) unknownText = sent.content;
        lastError = result.error;
        settleFlushes('failed', true);
        schedule(retryDelayMs(failures));
        advance('keep');
        return;
      case 'rejected':
        refused.add(fingerprint(sent.content));
        refusal = { error: result.error, permanent: result.permanent };
        if (result.permanent) rejected = true;
        // A text the writer changed meanwhile is sent at once; the refused one never is.
        advance('now');
        return;
    }
  };

  /**
   * Runs the queue from the base and the head. What the server confirmed is the base before the outcome is handled, also
   * after a failure, so that the next request, a read and a 409 start from what the server holds.
   */
  const runQueue = async (versions: VersionQueue) => {
    const result = await versions.run({ draft: base, head });
    bypassing = false;
    inFlight = false;
    if (disposed) return;
    base = result.confirmed.draft;
    head = result.confirmed.head;
    unknownText = undefined;
    if (result.kind !== 'failed') {
      failures = 0;
      lastError = undefined;
    }
    switch (result.kind) {
      case 'done':
        // The local text is sent next on what the run confirmed, if it differs.
        advance('now');
        return;
      case 'failed':
        failures++;
        lastError = result.error;
        unknownText = versions.getSnapshot().waiting[0]?.text;
        settleFlushes('failed', true);
        schedule(retryDelayMs(failures));
        advance('keep');
        return;
      case 'conflict':
        // The queue held its waiting versions; the local text stays. The newest draft the machine knows decides: a read
        // newer than the conflict and holding a text of this machine is the base, not a conflict. A conflict shows over
        // an old refusal of the local text.
        keep(result.server);
        reconcile();
        if (server !== undefined) rejected = false;
        advance('now');
        return;
      case 'deleted':
        refusal = { error: result.error, permanent: true };
        rejected = true;
        advance('now');
        return;
    }
  };

  const request = async (sent: Draft, seq: number) => {
    let result: SaveResult;
    try {
      result = await save(sent);
    } catch (error) {
      result = { kind: 'failed', error };
    }
    const fence = fencing;
    fencing = false;
    bypassing = false;
    inFlight = false;
    if (disposed) return;
    settle(sent, seq, result, fence);
  };

  /** The queue's state the machine last decided on. */
  let seenQueue = queue?.getSnapshot();
  /**
   * Brings the machine up to date with the queue: a version queued (or held) changes the state, one queued with nothing
   * else to save needs a write, one queued in a conflict is held. Every entry point calls it first, since a listener of
   * the queue called before the machine's may be calling.
   */
  const sync = () => {
    if (queue === undefined || disposed || queue.getSnapshot() === seenQueue) return;
    seenQueue = queue.getSnapshot();
    advance('keep');
  };
  const unsubscribeQueue = queue?.subscribe(sync) ?? (() => undefined);
  if (waiting() > 0) advance('keep');

  return {
    edit(next) {
      sync();
      if (disposed || next === content) return;
      content = next;
      editSeq++;
      advance('debounce');
    },

    flush() {
      if (disposed) return Promise.resolve('disposed');
      sync();
      const done = new Promise<FlushOutcome>((settle) => flushes.push({ seq: editSeq, settle }));
      advance('now');
      return done;
    },

    resolve(next, confirmed) {
      // A version queued in the conflict is held before the conflict is cleared.
      sync();
      if (disposed || server === undefined) return;
      server = undefined;
      base = confirmed;
      failures = 0;
      lastError = undefined;
      content = next;
      editSeq++;
      advance('now');
    },

    refresh(confirmed, keepText = false) {
      sync();
      if (disposed || confirmed.draftVersion <= base.draftVersion) return;
      if (!keepText && snapshot.status === 'saved' && later === undefined) {
        // No local edits, nothing pending: the newer draft simply replaces the text.
        base = confirmed;
        content = confirmed.content;
        editSeq++;
        advance('keep');
        return;
      }
      keep(confirmed);
      // In conflict, a newer draft from another device is the one to reconcile with now. One holding the local text
      // (a step of a reconciliation that did not finish) is not: it stays kept, for after `resolve`.
      if (server !== undefined && confirmed.draftVersion > server.draftVersion && confirmed.content !== content) {
        server = confirmed;
      }
      advance('keep');
    },

    getSnapshot() {
      sync();
      return snapshot;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeQueue();
      clearTimer();
      settleFlushes('disposed', true);
      listeners.clear();
    },
  };
};
