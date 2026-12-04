import { createAutosave, type Autosave, type Draft, type SaveResult } from '@reviewr/autosave';
import { createReconcileSession, type ReconcileSession, type SessionApi, type Side } from '@reviewr/reconcile';
import type { CreateRevisionInput, Document, DocumentDraft } from '@reviewr/shared';
import { ApiError, conflictOf, isServerUnreachable } from '@reviewr/shared';
import type { LocalCopy } from './localCopy';
import { createTitleSaver, type TitleSaver } from './title';

/** The draft an editor opens on: the document's draft, or its saved content when it has none. */
export const draftOf = (document: Document): Draft => {
  const { content, draftVersion } = document.draft ?? { content: document.content, draftVersion: 1 };
  return { content, draftVersion };
};

/** 4xx statuses a later attempt can still get through: everything else in 4xx refuses the text sent. */
const retryableClientErrors = new Set([408, 425, 429]);

/** Statuses that say the document itself is gone: no text will ever be accepted. */
const goneStatuses = new Set([404, 410]);

/**
 * Whether an answer says the document is gone (deleted elsewhere): a 410, or a 404 from the API itself. A 404 with no
 * body of the API (a proxy's page) says nothing of the document.
 */
export const isGone = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 410 || (error.status === 404 && error.body?.statusCode === 404));

/**
 * What a failed `saveDraft` means for the autosave: the other device's draft on a draft conflict, `rejected` when
 * sending the same text again cannot help (for good if the document was deleted), `failed` otherwise (network, 5xx).
 */
export const toSaveResult = (error: unknown): SaveResult => {
  const conflict = conflictOf(error);
  if (conflict?.code === 'draft_conflict') {
    return { kind: 'conflict', server: { content: conflict.draft.content, draftVersion: conflict.draft.draftVersion } };
  }
  if (
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    !retryableClientErrors.has(error.status)
  ) {
    return { kind: 'rejected', error, permanent: goneStatuses.has(error.status) };
  }
  return { kind: 'failed', error };
};

/** The text was changed before it was confirmed: the version would hold another text than the one asked for. */
export const textMoved = new Error('The text changed while the version was being saved');

export interface DraftsApi extends SessionApi {
  renameDocument(id: string, title: string | null): Promise<Document>;
}

export interface DraftsOptions {
  api: DraftsApi;
  /** Every request that settled, for the "Server unreachable" notification. */
  report: { reportSuccess(): void; reportError(error: unknown): void };
  /** A draft the autosave saved. */
  onDraft: (id: string, draft: DocumentDraft) => void;
  /** A document the server answered with: its text and revision (a version, a reconciliation), or its title. */
  onDocument: (document: Document, part: 'text' | 'title') => void;
  /** The copy of each text kept on the phone until the server confirmed it (see `localCopy.ts`); none if absent. */
  copy?: LocalCopy;
  debounceMs?: number;
  now?: () => Date;
  /** A new UUID, for the idempotency key of each "Save version" request. */
  newId: () => string;
}

/** A text the phone kept in its local buffer, with the server draft it was written from. */
export interface KeptText {
  content: string;
  base: Draft;
}

/** How a restore ended: `refused` while a conflict or a deletion holds the text, `failed` when it could not be kept. */
export type RestoreOutcome = { kind: 'restored' } | { kind: 'refused' } | { kind: 'failed'; error: unknown };

/** Names the version a restore keeps by its day, as `versionName` of `@reviewr/reconcile` does. */
const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });

/** What produced the session's result: "Keep mine" (the text in the field then) or a merge. */
export type ConfirmAction = 'keepMine' | 'merge';

/** What the app keeps for an open document, outside its screen: the autosave, its reconciliation, the title. */
export interface Entry {
  autosave: Autosave;
  session: ReconcileSession;
  title: TitleSaver;
  /** The document as last opened or read: shown when the app holds a text but cannot read the document. */
  document: Document;
  /** How many screens show it. */
  users: number;
  /** A screen opened it and does not hold it yet: it is not dropped meanwhile. */
  opening: boolean;
  /** The action of the last confirmation the session ran: what its `result` is, whatever was typed since. */
  action?: ConfirmAction;
  /** Whether the document is known to be gone, and the texts listed since (see `Recovery`). */
  recovery: RecoveryStore;
}

/**
 * What the phone knows of a document deleted elsewhere. Its versions went with it, so every text the entry held since
 * it was found gone is listed, the kept ones too, and stays listed until the writer discards it: a late answer that
 * makes the session forget its texts cannot take them off the list.
 */
export interface Recovery {
  gone: boolean;
  /** One row per text, in the order they were found. */
  texts: readonly HiddenText[];
}

export interface RecoveryStore {
  getSnapshot(): Recovery;
  subscribe(listener: () => void): () => void;
  /** The writer discards a listed text: it is not listed again. */
  discard(text: string): void;
}

export interface Drafts {
  /** The entry of a document, created on first use on its draft; a document read since goes to it (`read`). */
  open(document: Document): Entry;
  get(id: string): Entry | undefined;
  /** A document read from the server: a newer draft and title go to the entry, never over unsaved text. */
  read(document: Document): void;
  /** A screen shows the entry; the function returned says it left, which saves now (see `release`). */
  hold(id: string): () => void;
  /** Saves every document now (the app goes to the background). */
  flushAll(): void;
  /** Saves the draft, then makes it a version. Undefined when the draft could not be saved: the status says why. */
  saveVersion(id: string, revision: number, name?: string): Promise<Document | undefined>;
  /** In a draft conflict: keeps the other device's text as a version, then saves the local text. */
  keepMine(id: string): Promise<void>;
  /**
   * In a draft conflict: keeps the local text and the other device's text as versions, then saves `text`, their merge.
   * A merge that stops keeps `text` as the session's `result`, for the writer to retry or discard.
   */
  merge(id: string, text: string): Promise<void>;
  /** Whether "restore" may replace the text on screen now: not while a conflict or a deletion holds it. */
  canRestore(id: string): boolean;
  /**
   * Puts an old version's title and text in the editor as an edit. A text on screen that is not the head revision's
   * (`head`) is first kept as a version; if it cannot be, nothing is restored. `refused` when `canRestore` is false.
   */
  restore(
    id: string,
    version: { title: string | null; content: string },
    head: { revision: number; content: string },
  ): Promise<RestoreOutcome>;
  /** A read answered that the document is gone (see `Recovery`). */
  markGone(id: string): void;
  /** A read answered the document: it exists, whatever an earlier answer said. */
  markFound(id: string): void;
  /** Drops a deleted document's entry without saving; the phone's copy of its text goes too. */
  discard(id: string): void;
  /**
   * Opens the entry of a document on a text the phone kept, as the local text on the base it was written from, and
   * reconciles it with the document's draft read just now: saved if the server holds it, sent on the base if the server
   * is still there, a conflict if the server moved to another text, never a silent replacement either way. The entry
   * waits for the screen that read the document, as one `open` made. `false`, and nothing done, if the document has an
   * entry.
   */
  recover(document: Document, kept: KeptText): boolean;
}

const isConflict = (error: unknown): boolean => error instanceof ApiError && error.status === 409;

/** A text the app holds for a document and that the text field does not show. */
export interface HiddenText {
  text: string;
  /** The side it comes from, or `merged`: the result of a stopped merge, listed once the document is gone. */
  side: Side | 'merged';
  /** Whether the writer may discard it: the session holds it in no version, or the document is gone. */
  discardable: boolean;
}

/** Every text an entry holds besides the one in its text field: the merged text, the session's, the other device's. */
const everyText = ({ session, autosave }: Pick<Entry, 'session' | 'autosave'>): HiddenText[] => {
  const { texts, result } = session.getSnapshot();
  const machine = autosave.getSnapshot();
  const all: HiddenText[] = [];
  const add = (text: string, side: HiddenText['side']) => {
    if (text.trim() !== '' && !all.some((held) => held.text === text)) all.push({ text, side, discardable: true });
  };
  // The session's texts first: the result of a "Keep mine" is one of them, the writer's own text, not a merged one.
  for (const { text, side } of texts) add(text, side);
  if (result !== undefined) add(result, 'merged');
  if (machine.status === 'conflict') add(machine.server.content, 'theirs');
  return all;
};

const createRecovery = (held: () => HiddenText[]) => {
  let state: Recovery = { gone: false, texts: [] };
  const discarded = new Set<string>();
  const listeners = new Set<() => void>();
  const set = (next: Recovery) => {
    state = next;
    for (const listener of [...listeners]) listener();
  };
  /** Adds the texts held now that are not listed yet: the list only grows, but for the writer's discards. */
  const remember = (base: Recovery = state) => {
    const added = held().filter(({ text }) => !discarded.has(text) && !base.texts.some((row) => row.text === text));
    if (base !== state || added.length > 0) set({ ...base, texts: [...base.texts, ...added] });
  };
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    discard(text: string) {
      discarded.add(text);
      set({ ...state, texts: state.texts.filter((row) => row.text !== text) });
    },
    remember() {
      if (state.gone) remember();
    },
    markGone() {
      if (!state.gone) remember({ gone: true, texts: [] });
    },
    markFound() {
      if (!state.gone) return;
      discarded.clear();
      set({ gone: false, texts: [] });
    },
  };
};

/**
 * The texts of an entry that the editor does not show otherwise: the other device's text of a conflict, and every text
 * the session was given and has not kept, but the one in the text field. None of them is in the text field, and the
 * merge screen is not open when they are listed. The result of a stopped merge is shown on its own (`pendingMerge`).
 * None while a confirmation runs. Once the document is gone, the texts its recovery remembers, one row per text, but
 * the one in the text field.
 */
export const heldTexts = ({
  session,
  autosave,
  recovery,
}: Pick<Entry, 'session' | 'autosave' | 'recovery'>): HiddenText[] => {
  const machine = autosave.getSnapshot();
  const { gone, texts: remembered } = recovery.getSnapshot();
  if (gone) return remembered.filter(({ text }) => text !== machine.content);
  const { running, texts } = session.getSnapshot();
  if (running) return [];
  const hidden: HiddenText[] = texts
    .filter((held) => !held.kept && held.text !== machine.content)
    .map(({ text, side }) => ({ text, side, discardable: true }));
  if (machine.status === 'conflict') {
    const text = machine.server.content;
    // The session may have kept it as a version already, or hold it: then it is not listed, or not twice.
    if (text !== machine.content && !texts.some((held) => held.text === text)) {
      hidden.unshift({ text, side: 'theirs', discardable: false });
    }
  }
  return hidden;
};

/**
 * The document a screen shows: the one read from the server, else the one the app still holds a text for (deleted
 * elsewhere, in conflict, unsaved), so that the text can always be read and copied. Undefined: neither.
 */
export const shownDocument = (drafts: Drafts, id: string, read: Document | undefined): Document | undefined =>
  read ?? drafts.get(id)?.document;

export const createDrafts = (options: DraftsOptions): Drafts => {
  const { report, onDraft, onDocument, copy, debounceMs, now = () => new Date(), newId } = options;
  const entries = new Map<string, Entry>();
  /**
   * "Save version" requests whose answer was lost (the server was unreachable), by document: the version may exist.
   * Only the last one is kept, in memory: a restart of the app forgets it.
   */
  const lostVersions = new Map<string, CreateRevisionInput>();

  /**
   * The request to send for `input`, with an idempotency key. The request whose answer was lost is sent again as it
   * was, key and `baseRevision` included, when it saves the same draft (`draftVersion`) under the same name: the
   * server then answers the version it already made, whatever moved since. Any other request takes a new key.
   */
  const versionRequest = (id: string, input: Omit<CreateRevisionInput, 'idempotencyKey'>): CreateRevisionInput => {
    const lost = lostVersions.get(id);
    if (lost?.draftVersion === input.draftVersion && (lost.name ?? null) === (input.name ?? null)) return lost;
    return { ...input, idempotencyKey: newId() };
  };

  const recoveries = new Map<string, ReturnType<typeof createRecovery>>();
  const markGone = (id: string) => recoveries.get(id)?.markGone();
  const markFound = (id: string) => recoveries.get(id)?.markFound();

  const reported = async <T>(id: string, request: () => Promise<T>, read = false): Promise<T> => {
    try {
      const answer = await request();
      // Only a read proves the document is there: a late answer to a write sent before the deletion does not.
      if (read) markFound(id);
      report.reportSuccess();
      return answer;
    } catch (error) {
      // Before anyone hears of the failure, so that what it shows already knows.
      if (isGone(error)) markGone(id);
      report.reportError(error);
      throw error;
    }
  };
  const api: DraftsApi = {
    getDocument: (id) => reported(id, () => options.api.getDocument(id), true),
    saveDraft: (id, input) => reported(id, () => options.api.saveDraft(id, input)),
    createRevision: (id, input) => reported(id, () => options.api.createRevision(id, input)),
    renameDocument: (id, title) => reported(id, () => options.api.renameDocument(id, title)),
  };

  const create = (document: Document, base: Draft = draftOf(document)): Entry => {
    const { id } = document;
    const autosave = createAutosave({
      base,
      debounceMs,
      save: async (draft) => {
        try {
          const saved = await api.saveDraft(id, draft);
          onDraft(id, saved);
          return { kind: 'saved', draftVersion: saved.draftVersion };
        } catch (error) {
          return toSaveResult(error);
        }
      },
    });
    // The phone's copy follows every state of the machine, before anything else hears it.
    if (copy !== undefined) autosave.subscribe(() => copy.mirror(id, autosave.getSnapshot()));
    const session = createReconcileSession({
      id,
      autosave,
      api,
      isConflict,
      // The session's document goes to the machine here, not through a screen: when the other device wrote again
      // and no editor is shown, the entry still learns that text, and lists it. Its title is not the newest known.
      onDocument: (saved) => {
        autosave.refresh(draftOf(saved));
        const entry = entries.get(id);
        if (entry !== undefined) entry.document = { ...saved, title: entry.document.title };
        onDocument(saved, 'text');
      },
      now,
    });
    const title = createTitleSaver({
      initial: document.title,
      debounceMs,
      rename: async (value) => onDocument(await api.renameDocument(id, value), 'title'),
    });
    const recovery = createRecovery(() => everyText({ session, autosave }));
    // Every text the entry comes to hold once the document is gone is listed, until the writer discards it.
    session.subscribe(recovery.remember);
    autosave.subscribe(recovery.remember);
    recoveries.set(id, recovery);
    return { autosave, session, title, document, users: 0, opening: false, recovery };
  };

  const entryOf = (id: string): Entry => {
    const entry = entries.get(id);
    if (entry === undefined) throw new Error(`No draft is open for document ${id}`);
    return entry;
  };

  const drop = (id: string, entry: Entry) => {
    if (entries.get(id) === entry) entries.delete(id);
    if (recoveries.get(id) === entry.recovery) recoveries.delete(id);
    entry.autosave.dispose();
    entry.title.dispose();
  };

  /**
   * No screen shows the entry: it saves now, and is dropped once the text and the title are saved. It keeps retrying
   * meanwhile. After a conflict or a refusal it stays, so opening the document again shows the text and the notice.
   */
  const release = (id: string, entry: Entry) => {
    if (entry.users > 0) return;
    void entry.autosave.flush();
    entry.title.blur();
    const check = () => {
      const { status } = entry.autosave.getSnapshot();
      if (entry.users > 0 || entry.opening || status === 'conflict' || status === 'rejected') {
        stop();
      } else if (status === 'saved' && entry.title.getSnapshot().status === 'saved') {
        stop();
        drop(id, entry);
      }
    };
    const unsubscribers = [entry.autosave.subscribe(check), entry.title.subscribe(check)];
    const stop = () => unsubscribers.forEach((unsubscribe) => unsubscribe());
    check();
  };

  const canRestore = (id: string): boolean => {
    const entry = entries.get(id);
    // Gone: the text on screen may be the last copy, and no version can keep it first.
    if (entry === undefined || entry.session.getSnapshot().running || entry.recovery.getSnapshot().gone) return false;
    const state = entry.autosave.getSnapshot();
    return state.status !== 'conflict' && !(state.status === 'rejected' && state.permanent);
  };

  const saveVersion = async (id: string, revision: number, name?: string): Promise<Document | undefined> => {
    const { autosave } = entryOf(id);
    const text = autosave.getSnapshot().content;
    if ((await autosave.flush()) !== 'saved') return undefined;
    // The flush may end on a later text, typed after the tap and sent along with it: that one is not the version.
    const { content } = autosave.getSnapshot().base;
    let { draftVersion } = autosave.getSnapshot().base;
    if (content !== text) throw textMoved;
    let baseRevision = revision;
    // The head moved elsewhere, not the draft: that version stays in the history, and the draft is saved over it. Or
    // the draft's counter moved, not its text: the version is sent again on the new counter.
    for (let attempt = 1; ; attempt++) {
      const request = versionRequest(id, {
        name,
        draftVersion,
        baseRevision: baseRevision === 0 ? null : baseRevision,
      });
      try {
        const saved = await api.createRevision(id, request);
        lostVersions.delete(id);
        // A request sent again answers the document as it is now: a later head, a draft saved elsewhere since. Both
        // are taken as any read's, never over a local text (see `refresh`).
        autosave.refresh(draftOf(saved));
        onDocument(saved, 'text');
        return saved;
      } catch (error) {
        // Kept when its answer was lost; any answer of the server ends its key, which would be refused with another
        // request.
        if (isServerUnreachable(error)) lostVersions.set(id, request);
        else lostVersions.delete(id);
        const conflict = conflictOf(error);
        // The draft moved elsewhere: the local text stays, and is a conflict unless the draft holds it.
        if (conflict?.code === 'draft_conflict') autosave.refresh(conflict.draft, true);
        if (attempt === 3) throw error;
        if (conflict?.code === 'stale_revision') {
          baseRevision = conflict.revision;
        } else if (conflict?.code === 'draft_conflict' && conflict.draft.content === content) {
          // The server's draft holds exactly the text asked for, on a later counter: it moved alone (a save of the
          // same text), or another device changed the text and came back to it. The version of that text is sent
          // again on the new counter, under a new key (see `versionRequest`). Never when the texts differ.
          draftVersion = conflict.draft.draftVersion;
        } else {
          throw error;
        }
      }
    }
  };

  const read = (document: Document) => {
    const entry = entries.get(document.id);
    if (entry === undefined) return;
    entry.document = document;
    if (document.draft !== undefined) entry.autosave.refresh(draftOf(document));
    entry.title.refresh(document.title);
  };

  return {
    open(document) {
      let entry = entries.get(document.id);
      if (entry === undefined) {
        entry = create(document);
        entries.set(document.id, entry);
      } else {
        read(document);
      }
      if (entry.users === 0) entry.opening = true;
      return entry;
    },

    get: (id) => entries.get(id),

    read,

    hold(id) {
      const entry = entryOf(id);
      entry.users++;
      entry.opening = false;
      return () => {
        entry.users--;
        // Deferred, so a screen shown again at once (a remount) keeps the same entry.
        queueMicrotask(() => release(id, entry));
      };
    },

    flushAll() {
      for (const entry of entries.values()) {
        void entry.autosave.flush();
        entry.title.blur();
      }
    },

    saveVersion,

    async keepMine(id) {
      const entry = entryOf(id);
      const state = entry.autosave.getSnapshot();
      if (state.status !== 'conflict' || entry.session.getSnapshot().running) return;
      entry.action = 'keepMine';
      await entry.session.confirm(state.content);
    },

    async merge(id, text) {
      const entry = entryOf(id);
      if (entry.autosave.getSnapshot().status !== 'conflict' || entry.session.getSnapshot().running) return;
      entry.action = 'merge';
      await entry.session.confirm(text);
    },

    canRestore,

    async restore(id, version, head) {
      if (!canRestore(id)) return { kind: 'refused' };
      const { autosave, title } = entryOf(id);
      const text = autosave.getSnapshot().content;
      // The text on screen may be in no version: it is kept as one before it is replaced.
      if (text !== head.content) {
        let kept: Document | undefined;
        try {
          kept = await saveVersion(id, head.revision, `Before restore — ${day.format(now())}`);
        } catch (error) {
          return { kind: 'failed', error };
        }
        if (kept === undefined) {
          const state = autosave.getSnapshot();
          if (state.status === 'retrying' || state.status === 'rejected') return { kind: 'failed', error: state.error };
          return { kind: 'refused' };
        }
      }
      if (!canRestore(id) || autosave.getSnapshot().content !== text) return { kind: 'failed', error: textMoved };
      title.edit(version.title ?? '');
      autosave.edit(version.content);
      return { kind: 'restored' };
    },

    markGone,
    markFound,

    discard(id) {
      const entry = entries.get(id);
      if (entry !== undefined) drop(id, entry);
      lostVersions.delete(id);
      copy?.forget(id);
    },

    recover(document, kept) {
      const { id } = document;
      if (entries.has(id)) return false;
      const entry = create(document, kept.base);
      entries.set(id, entry);
      entry.autosave.edit(kept.content);
      // Kept, never taken as the text: a draft holding another text than the kept one and its base is a conflict.
      entry.autosave.refresh(draftOf(document), true);
      // Restored on the read of a screen that opens it next: kept for that screen (see `release`), and saved meanwhile
      // as any edit.
      entry.opening = true;
      return true;
    },
  };
};
