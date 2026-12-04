import { randomUUID as newId } from 'node:crypto';
import type { Document } from '@reviewr/shared';
import { ApiError, isServerUnreachable, NetworkError } from '@reviewr/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDrafts, heldTexts, isGone, shownDocument, type Entry } from './drafts';
import { FakeApi } from './fakeApi';
import { pendingMerge } from './mergeScreen';

const debounceMs = 1000;

/** What the editor passes to `pendingMerge`. */
const screenOf = (entry: Entry) => ({ action: entry.action, gone: entry.recovery.getSnapshot().gone });

const setup = (content = 'base', server = new FakeApi(content)) => {
  const report = { reportSuccess: vi.fn(), reportError: vi.fn() };
  const documents: Document[] = [];
  const drafts = createDrafts({
    api: server,
    report,
    onDraft: () => undefined,
    onDocument: (document) => documents.push(document),
    debounceMs,
    now: () => new Date('2026-11-16T10:00:00Z'),
    newId,
  });
  const entry = drafts.open(server.read());
  const leave = drafts.hold('doc');
  const state = () => entry.autosave.getSnapshot();
  return { server, report, documents, drafts, entry, leave, state };
};

/** Lets the timers run for `ms`, and every answer settle. */
const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

/** Puts the machine in a draft conflict: another device saved `theirs`, this one typed `mine`. */
const conflict = async (setupResult: ReturnType<typeof setup>, theirs = 'theirs', mine = 'mine') => {
  setupResult.server.otherDevice(theirs);
  setupResult.entry.autosave.edit(mine);
  await wait(debounceMs);
  expect(setupResult.state()).toMatchObject({ status: 'conflict', content: mine, server: { content: theirs } });
  setupResult.server.overwritten = [];
  setupResult.server.log = [];
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createDrafts', () => {
  it('opens on the draft, or on the saved content of a document without one', () => {
    const { server, drafts } = setup();
    server.otherDevice('the draft');
    expect(drafts.open({ ...server.read(), id: 'other' }).autosave.getSnapshot().content).toBe('the draft');
    const { draft: _draft, ...withoutDraft } = { ...server.read(), id: 'old' };
    expect(drafts.open(withoutDraft).autosave.getSnapshot().content).toBe('base');
  });

  it('saves the text as a draft soon after the writer stops typing, without a revision', async () => {
    const { server, entry, state } = setup();
    entry.autosave.edit('base and more');
    expect(state().status).toBe('unsaved');
    await wait(debounceMs);
    expect(state()).toMatchObject({ status: 'saved', content: 'base and more' });
    expect(server.draft.content).toBe('base and more');
    expect(server.revisions).toHaveLength(1);
  });

  it('sends the text typed during a delayed answer right after it', async () => {
    const { server, entry, state } = setup();
    server.paused = true;
    entry.autosave.edit('one');
    await wait(debounceMs);
    expect(state().status).toBe('saving');
    entry.autosave.edit('one two');
    server.paused = false;
    server.release();
    await wait();
    expect(state()).toMatchObject({ status: 'saved', content: 'one two' });
    expect(server.log).toEqual(['saveDraft one', 'saveDraft one two']);
  });

  it('keeps the text and retries after a failed request', async () => {
    const { server, report, entry, state } = setup();
    server.failing = new NetworkError(new TypeError('offline'));
    entry.autosave.edit('written offline');
    await wait(debounceMs);
    expect(state()).toMatchObject({ status: 'retrying', content: 'written offline' });
    expect(report.reportError).toHaveBeenCalledWith(server.failing);
    server.failing = undefined;
    await wait(1000);
    expect(state().status).toBe('saved');
    expect(server.draft.content).toBe('written offline');
    expect(report.reportSuccess).toHaveBeenCalled();
  });

  it('saves the text typed just before leaving the screen, then forgets the document', async () => {
    const { server, drafts, entry, leave } = setup();
    server.paused = true;
    entry.autosave.edit('last words');
    entry.title.edit('A title');
    leave();
    await wait();
    // Sent at once, without waiting for the debounce.
    expect(entry.autosave.getSnapshot().status).toBe('saving');
    expect(drafts.get('doc')).toBe(entry);
    server.paused = false;
    server.release();
    await wait();
    expect(server.draft.content).toBe('last words');
    expect(server.document.title).toBe('A title');
    expect(drafts.get('doc')).toBeUndefined();
  });

  it('keeps a document a screen opens again while its text is being saved', async () => {
    const { server, drafts, entry, leave } = setup();
    server.paused = true;
    entry.autosave.edit('last words');
    leave();
    await wait();
    // Another screen opens the document; the answer arrives before that screen holds it.
    expect(drafts.open(server.read())).toBe(entry);
    server.paused = false;
    server.release();
    await wait();
    expect(drafts.get('doc')).toBe(entry);
    drafts.hold('doc');
    entry.autosave.edit('more words');
    await wait(debounceMs);
    expect(server.draft.content).toBe('more words');
  });

  it('keeps retrying a text left while the server is unreachable', async () => {
    const { server, drafts, entry, leave } = setup();
    server.failing = new NetworkError(new TypeError('offline'));
    entry.autosave.edit('left offline');
    leave();
    await wait(5000);
    expect(drafts.get('doc')).toBe(entry);
    server.failing = undefined;
    await wait(30_000);
    expect(server.draft.content).toBe('left offline');
    expect(drafts.get('doc')).toBeUndefined();
  });

  it('saves every document when the app goes to the background', async () => {
    const { server, drafts, entry } = setup();
    entry.autosave.edit('in background');
    drafts.flushAll();
    await wait();
    expect(server.draft.content).toBe('in background');
  });

  describe('draft conflict', () => {
    it('stops saving and keeps the text on screen', async () => {
      const context = setup();
      await conflict(context);
      context.entry.autosave.edit('mine, edited');
      await wait(10 * debounceMs);
      expect(context.state()).toMatchObject({ status: 'conflict', content: 'mine, edited' });
      expect(context.server.log).toEqual([]);
      expect(context.server.draft.content).toBe('theirs');
    });

    it('"Keep mine" keeps the other text as a version before any request overwrites it, then saves mine', async () => {
      const context = setup();
      const { server, drafts, state, documents } = context;
      await conflict(context);
      await drafts.keepMine('doc');
      await wait();
      expect(server.revisions.map((revision) => revision.content)).toEqual(['base', 'theirs']);
      expect(server.revisions[1]?.name).toMatch(/^Other device/);
      expect(server.overwritten).toEqual([{ text: 'theirs', kept: true }]);
      expect(server.log).toEqual(['getDocument', 'createRevision theirs', 'saveDraft mine']);
      expect(state()).toMatchObject({ status: 'saved', content: 'mine' });
      expect(server.draft.content).toBe('mine');
      expect(documents.at(-1)?.revision).toBe(2);
    });

    it('keeps the text and says why when "Keep mine" stops, and can be tried again', async () => {
      const context = setup();
      const { server, drafts, entry, state } = context;
      await conflict(context);
      server.failing = new NetworkError(new TypeError('offline'));
      await drafts.keepMine('doc');
      expect(entry.session.getSnapshot()).toMatchObject({ running: false, stop: { reason: 'failed' } });
      expect(state()).toMatchObject({ status: 'conflict', content: 'mine' });
      expect(server.overwritten).toEqual([]);

      server.failing = undefined;
      await drafts.keepMine('doc');
      await wait();
      expect(state()).toMatchObject({ status: 'saved', content: 'mine' });
      expect(server.overwritten).toEqual([{ text: 'theirs', kept: true }]);
    });

    it('holds an earlier local text a stopped "Keep mine" was given, until it is kept or discarded', async () => {
      const context = setup();
      const { server, drafts, entry, state } = context;
      await conflict(context, 'theirs', 'M1');
      server.failing = new NetworkError(new TypeError('offline'));
      await drafts.keepMine('doc');
      entry.autosave.edit('M2');
      // Neither the other device's text nor M1 is on screen or in a version: the editor lists them, with "Discard".
      const hidden = () => heldTexts(entry).map(({ text }) => text);
      expect(hidden()).toEqual(['theirs', 'M1']);

      server.failing = undefined;
      await drafts.keepMine('doc');
      await wait();
      expect(server.revisions.map((revision) => revision.content)).toEqual(expect.arrayContaining(['theirs', 'M1']));
      expect(state()).toMatchObject({ status: 'saved', content: 'M2' });
      expect(hidden()).toEqual([]);
    });

    it('shows the other device’s text of a conflict, before "Keep mine" and when the other device writes again', async () => {
      const context = setup();
      const { server, drafts, entry, state } = context;
      await conflict(context, 'theirs', 'mine');
      // The editor shows "mine" only: the other text is listed, with nothing to discard, as the session does not hold it.
      expect(heldTexts(entry)).toEqual([{ text: 'theirs', side: 'theirs', discardable: false }]);

      server.paused = true;
      const keeping = drafts.keepMine('doc');
      expect(heldTexts(entry)).toEqual([]);
      server.otherDevice('theirs, again');
      server.paused = false;
      server.release();
      await keeping;
      expect(entry.session.getSnapshot().stop).toEqual({ reason: 'moved' });
      expect(state()).toMatchObject({ status: 'conflict', content: 'mine', server: { content: 'theirs, again' } });
      const hidden = heldTexts(entry).map(({ text }) => text);
      expect(hidden).toContain('theirs, again');
      expect(hidden).not.toContain('mine');
      expect(new Set(hidden).size).toBe(hidden.length);

      await drafts.keepMine('doc');
      await wait();
      expect(state()).toMatchObject({ status: 'saved', content: 'mine' });
      expect(heldTexts(entry)).toEqual([]);
    });

    it('learns the text the other device wrote during "Keep mine" with no editor shown, and lists it', async () => {
      const context = setup();
      const { server, drafts, entry, leave, state } = context;
      // The other device's first text is already a version: only its second one is in no version.
      server.otherDevice('T1');
      server.otherVersion('T1');
      entry.autosave.edit('mine');
      await wait(debounceMs);
      expect(state()).toMatchObject({ status: 'conflict', server: { content: 'T1' } });

      server.paused = true;
      const keeping = drafts.keepMine('doc');
      leave();
      server.otherDevice('T2');
      server.paused = false;
      server.release();
      await keeping;
      await wait();
      expect(entry.session.getSnapshot().stop).toEqual({ reason: 'moved' });

      // No screen read the document, and the server can no longer give it.
      server.gone = true;
      expect(drafts.get('doc')).toBe(entry);
      expect(state()).toMatchObject({ status: 'conflict', content: 'mine', server: { content: 'T2' } });
      expect(entry.document.draft?.content).toBe('T2');
      expect(heldTexts(entry).map(({ text }) => text)).toEqual(['T2']);
      expect(server.overwritten.filter((item) => !item.kept)).toEqual([]);
    });

    it('holds the other device’s text when "Keep mine" stopped and the document is then deleted', async () => {
      const context = setup();
      const { server, drafts, entry, state } = context;
      await conflict(context, 'theirs', 'mine');
      server.failing = new NetworkError(new TypeError('offline'));
      await drafts.keepMine('doc');
      server.failing = undefined;
      server.gone = true;
      await drafts.keepMine('doc');
      // "theirs" is in no version and the document is gone: it is listed, as the editor only shows "mine".
      expect(server.revisions.map((revision) => revision.content)).not.toContain('theirs');
      expect(state().content).toBe('mine');
      expect(heldTexts(entry)).toEqual([{ text: 'theirs', side: 'theirs', discardable: true }]);
    });

    it('lets the writer discard an earlier text a stopped "Keep mine" holds', async () => {
      const context = setup();
      const { server, drafts, entry } = context;
      await conflict(context, 'theirs', 'M1');
      server.failing = new NetworkError(new TypeError('offline'));
      await drafts.keepMine('doc');
      entry.autosave.edit('M2');
      entry.session.discardText('M1');
      expect(heldTexts(entry).map(({ text }) => text)).toEqual(['theirs']);
    });

    it('stops when the other device writes again during "Keep mine", without overwriting its text', async () => {
      const context = setup();
      const { server, drafts, entry, state } = context;
      await conflict(context);
      server.paused = true;
      const keeping = drafts.keepMine('doc');
      server.otherDevice('theirs, again');
      server.paused = false;
      server.release();
      await keeping;
      expect(entry.session.getSnapshot().stop).toEqual({ reason: 'moved' });
      expect(state()).toMatchObject({ status: 'conflict', content: 'mine' });
      expect(server.overwritten.filter((item) => !item.kept)).toEqual([]);
    });
  });

  describe('merge', () => {
    it('saves the merged text, after keeping both texts it replaces as versions', async () => {
      const context = setup();
      const { server, drafts, state } = context;
      await conflict(context, 'theirs', 'mine');
      await drafts.merge('doc', 'merged');
      await wait();
      expect(server.revisions.map((revision) => revision.content)).toEqual(['base', 'theirs', 'mine']);
      expect(server.revisions.map((revision) => revision.name)).toEqual([
        undefined,
        expect.stringMatching(/^Other device/),
        expect.stringMatching(/^This device/),
      ]);
      expect(server.overwritten.filter((item) => !item.kept)).toEqual([]);
      expect(state()).toMatchObject({ status: 'saved', content: 'merged' });
      expect(server.draft.content).toBe('merged');
    });

    it('keeps the phone’s text and the merged text when the merge stops, and can be retried', async () => {
      const context = setup();
      const { server, drafts, entry, state } = context;
      await conflict(context, 'theirs', 'mine');
      server.failing = new NetworkError(new TypeError('offline'));
      await drafts.merge('doc', 'merged');
      expect(entry.session.getSnapshot()).toMatchObject({ stop: { reason: 'failed' }, result: 'merged' });
      expect(pendingMerge(entry.session.getSnapshot(), state(), screenOf(entry))).toBe('merged');
      expect(state()).toMatchObject({ status: 'conflict', content: 'mine', server: { content: 'theirs' } });
      expect(server.draft.content).toBe('theirs');

      server.failing = undefined;
      await drafts.merge('doc', 'merged');
      await wait();
      expect(state()).toMatchObject({ status: 'saved', content: 'merged' });
      expect(server.revisions.map((revision) => revision.content)).toEqual(expect.arrayContaining(['theirs', 'mine']));
      expect(pendingMerge(entry.session.getSnapshot(), state(), screenOf(entry))).toBeUndefined();
    });

    it('stops when the other device writes again during the merge, keeping every text', async () => {
      const context = setup();
      const { server, drafts, entry, state } = context;
      await conflict(context, 'theirs', 'mine');
      server.paused = true;
      const merging = drafts.merge('doc', 'merged');
      server.otherDevice('theirs, again');
      server.paused = false;
      server.release();
      await merging;
      expect(entry.session.getSnapshot()).toMatchObject({ stop: { reason: 'moved' }, result: 'merged' });
      // The merge screen is computed again on the new text; the merged text waits to be retried or discarded.
      expect(state()).toMatchObject({ status: 'conflict', content: 'mine', server: { content: 'theirs, again' } });
      expect(pendingMerge(entry.session.getSnapshot(), state(), screenOf(entry))).toBe('merged');
      expect(server.overwritten.filter((item) => !item.kept)).toEqual([]);
      expect(server.draft.content).toBe('theirs, again');

      entry.session.dismissResult();
      expect(pendingMerge(entry.session.getSnapshot(), state(), screenOf(entry))).toBeUndefined();
      await drafts.merge('doc', 'merged again');
      await wait();
      expect(state()).toMatchObject({ status: 'saved', content: 'merged again' });
      expect(server.revisions.map((revision) => revision.content)).toEqual(
        expect.arrayContaining(['theirs', 'theirs, again', 'mine']),
      );
    });

    it('lists every text it holds once the document is deleted elsewhere, the kept ones and the merged text too', async () => {
      const context = setup();
      const { server, drafts, entry, state } = context;
      await conflict(context, 'T1', 'mine');
      // The merge keeps T1 as a version, then the other device writes T2: the merge stops on it.
      server.paused = true;
      const merging = drafts.merge('doc', 'merged');
      for (let step = 0; step < 2; step++) {
        server.release();
        await wait();
      }
      expect(server.log).toEqual(['getDocument', 'createRevision T1']);
      server.otherDevice('T2');
      server.paused = false;
      server.release();
      await merging;
      expect(entry.session.getSnapshot()).toMatchObject({ stop: { reason: 'moved' }, result: 'merged' });
      expect(entry.session.getSnapshot().texts).toContainEqual({ text: 'T1', side: 'theirs', kept: true });
      expect(state()).toMatchObject({ status: 'conflict', content: 'mine', server: { content: 'T2' } });
      // While the document is there, T1 is in its history: not listed.
      expect(heldTexts(entry).map(({ text }) => text)).not.toContain('T1');

      // The document is deleted on the other device; a request of the phone learns it.
      server.gone = true;
      await drafts.merge('doc', 'merged');
      expect(entry.recovery.getSnapshot().gone).toBe(true);
      // Its versions went with it: every text the phone holds is listed, but the one in the text field.
      expect(heldTexts(entry)).toEqual(
        expect.arrayContaining([
          { text: 'merged', side: 'merged', discardable: true },
          { text: 'T1', side: 'theirs', discardable: true },
          { text: 'T2', side: 'theirs', discardable: true },
        ]),
      );
      expect(heldTexts(entry).map(({ text }) => text)).not.toContain('mine');
      // Nothing to retry: the merged text is listed with the others, once.
      expect(pendingMerge(entry.session.getSnapshot(), state(), screenOf(entry))).toBeUndefined();
    });

    it('lists nothing once the document is gone after a confirmation was applied: the session forgot its texts', async () => {
      const context = setup();
      const { drafts, entry, state } = context;
      await conflict(context, 'theirs', 'mine');
      await drafts.keepMine('doc');
      await wait();
      expect(state()).toMatchObject({ status: 'saved', content: 'mine' });
      // Applied: the session forgets its texts, as they are in the history. Nothing to list, even once gone.
      drafts.markGone('doc');
      expect(heldTexts(entry)).toEqual([]);
    });

    it('a stopped "Keep mine" stays one when the writer types after it, a stopped merge stays one when it equals the text', async () => {
      const context = setup();
      const { server, drafts, entry, state } = context;
      await conflict(context, 'theirs', 'M1');
      server.failing = new NetworkError(new TypeError('offline'));
      await drafts.keepMine('doc');
      entry.autosave.edit('M2');
      // The session's result is M1, no longer the text in the field: still not a merged text.
      expect(entry.session.getSnapshot().result).toBe('M1');
      expect(pendingMerge(entry.session.getSnapshot(), state(), screenOf(entry))).toBeUndefined();
      expect(heldTexts(entry).map(({ text }) => text)).toEqual(['theirs', 'M1']);

      // A merge whose result is the text in the field, stopped: it waits to be retried or discarded.
      await drafts.merge('doc', 'M2');
      expect(entry.session.getSnapshot()).toMatchObject({ stop: { reason: 'failed' }, result: 'M2' });
      expect(state().content).toBe('M2');
      expect(pendingMerge(entry.session.getSnapshot(), state(), screenOf(entry))).toBe('M2');
    });

    it('does nothing outside a conflict', async () => {
      const { server, drafts, state } = setup();
      await drafts.merge('doc', 'merged');
      expect(server.log).toEqual([]);
      expect(state().content).toBe('base');
    });
  });

  describe('a document deleted elsewhere', () => {
    const notFound = () => new ApiError(404, { statusCode: 404, message: 'Document not found' });
    const listed = (entry: Entry) => heldTexts(entry).map(({ text }) => text);

    it('tells whoever listens when it is found gone, whatever else changes', () => {
      const { drafts, entry } = setup();
      const heard = vi.fn();
      entry.recovery.subscribe(heard);
      drafts.markGone('doc');
      expect(heard).toHaveBeenCalled();
      expect(entry.recovery.getSnapshot().gone).toBe(true);
    });

    it('takes a 410 or a 404 of the API as a deletion, not a 404 with no body of the API (a proxy)', () => {
      expect(isGone(notFound())).toBe(true);
      expect(isGone(new ApiError(410, { statusCode: 410, message: 'Document deleted' }))).toBe(true);
      expect(isGone(new ApiError(404, undefined))).toBe(false);
    });

    it('restores nothing once gone: the text on screen may be the last copy', async () => {
      const { drafts, state } = setup();
      drafts.markGone('doc');
      expect(drafts.canRestore('doc')).toBe(false);
      const outcome = await drafts.restore('doc', { title: null, content: 'old' }, { revision: 1, content: 'base' });
      expect(outcome).toEqual({ kind: 'refused' });
      expect(state().content).toBe('base');
    });

    it('offers the stopped merge again once a read finds the document, after a 404 that was not a deletion', async () => {
      const context = setup();
      const { server, drafts, entry, state } = context;
      await conflict(context, 'theirs', 'mine');
      server.failing = notFound();
      await drafts.merge('doc', 'merged');
      expect(entry.recovery.getSnapshot().gone).toBe(true);
      expect(pendingMerge(entry.session.getSnapshot(), state(), screenOf(entry))).toBeUndefined();
      server.failing = undefined;
      drafts.markFound('doc');
      expect(pendingMerge(entry.session.getSnapshot(), state(), screenOf(entry))).toBe('merged');
      expect(heldTexts(entry).map(({ text }) => text)).not.toContain('merged');
    });

    it('keeps listing both texts when a late answer applies the merge after the deletion was found', async () => {
      const context = setup();
      const { server, drafts, entry, state } = context;
      await conflict(context, 'theirs', 'mine');
      // The last "keep as a version" request is made, but its answer waits.
      const createRevision = server.createRevision.bind(server);
      let answer: (() => void) | undefined;
      server.createRevision = async (id, input) => {
        const saved = await createRevision(id, input);
        if (saved.content === 'mine') await new Promise<void>((resume) => (answer = resume));
        return saved;
      };
      const merging = drafts.merge('doc', 'merged');
      await wait();
      expect(answer).toBeDefined();
      // Deleted elsewhere; a read of the phone learns it while the merge still runs.
      server.gone = true;
      drafts.markGone('doc');
      // The phone's own text is still the one in the field: listed once it is not.
      expect(listed(entry)).toEqual(['theirs', 'merged']);
      answer?.();
      await merging;
      await wait(debounceMs);
      // The session applied the merge and forgot its texts; the merged draft could not be saved.
      expect(entry.session.getSnapshot().texts).toEqual([]);
      expect(state()).toMatchObject({ status: 'rejected', content: 'merged' });
      expect(listed(entry)).toEqual(['theirs', 'mine']);
      // Only the writer takes a text off the list.
      entry.recovery.discard('theirs');
      expect(listed(entry)).toEqual(['mine']);
    });

    it('lists a text once when the stopped merge and the other device hold the same one', async () => {
      const context = setup();
      const { server, drafts, entry, state } = context;
      await conflict(context, 'theirs', 'mine');
      server.failing = new NetworkError(new TypeError('offline'));
      await drafts.merge('doc', 'M');
      server.failing = undefined;
      server.otherDevice('M');
      drafts.read(server.read());
      expect(state()).toMatchObject({ status: 'conflict', server: { content: 'M' } });
      drafts.markGone('doc');
      const texts = listed(entry);
      expect(texts.filter((text) => text === 'M')).toHaveLength(1);
      expect(new Set(texts).size).toBe(texts.length);
    });
  });

  describe('failures that will not go away', () => {
    it('stops saving for good a document deleted elsewhere, and keeps the text', async () => {
      const { server, drafts, entry, leave, state } = setup();
      server.gone = true;
      entry.autosave.edit('written after the deletion');
      await wait(debounceMs);
      expect(state()).toMatchObject({ status: 'rejected', permanent: true, content: 'written after the deletion' });
      server.gone = false;
      entry.autosave.edit('more');
      leave();
      await wait(60_000);
      expect(server.log).toEqual([]);
      expect(drafts.get('doc')).toBe(entry);
      expect(drafts.canRestore('doc')).toBe(false);
    });

    it('shows the text of a document deleted elsewhere when the document cannot be read any more', async () => {
      const { server, drafts, entry, leave } = setup();
      server.gone = true;
      entry.autosave.edit('only here');
      await wait(debounceMs);
      leave();
      await wait();
      // The query was collected, and reading the document again fails: the app still shows the text it holds.
      const shown = shownDocument(drafts, 'doc', undefined);
      expect(shown?.id).toBe('doc');
      expect(drafts.open(shown!).autosave.getSnapshot()).toMatchObject({
        status: 'rejected',
        permanent: true,
        content: 'only here',
      });
    });

    it('shows nothing for a document the app holds no text for', async () => {
      const { drafts, leave } = setup();
      leave();
      await wait();
      expect(shownDocument(drafts, 'doc', undefined)).toBeUndefined();
    });

    it('keeps a refused text on screen, and saves it once changed', async () => {
      const { server, entry, state } = setup();
      entry.autosave.edit('a text far too large for this server');
      await wait(debounceMs);
      expect(state()).toMatchObject({ status: 'rejected', permanent: false });
      await wait(60_000);
      expect(server.log).toHaveLength(1);
      entry.autosave.edit('a short text');
      await wait(debounceMs);
      expect(state()).toMatchObject({ status: 'saved', content: 'a short text' });
    });
  });

  describe('saveVersion', () => {
    it('saves the draft, then makes it a version', async () => {
      const { server, drafts, entry, state } = setup();
      entry.autosave.edit('version two');
      const saved = await drafts.saveVersion('doc', 1);
      expect(saved?.revision).toBe(2);
      expect(server.revisions.at(-1)).toMatchObject({ revision: 2, content: 'version two', name: undefined });
      expect(state().status).toBe('saved');
    });

    it('is retried on the new head when the head moved elsewhere', async () => {
      const { server, drafts, entry } = setup();
      entry.autosave.edit('mine');
      await wait(debounceMs);
      server.otherVersion('a version from elsewhere');
      const saved = await drafts.saveVersion('doc', 1);
      expect(saved?.revision).toBe(3);
      expect(server.log.filter((request) => request.startsWith('createRevision'))).toHaveLength(2);
      expect(server.revisions.map((revision) => revision.content)).toEqual([
        'base',
        'a version from elsewhere',
        'mine',
      ]);
    });

    it('is a conflict when the draft moved elsewhere, and keeps the text', async () => {
      const { server, drafts, entry, state } = setup();
      entry.autosave.edit('mine');
      await wait(debounceMs);
      server.otherDevice('theirs');
      await expect(drafts.saveVersion('doc', 1)).rejects.toMatchObject({ status: 409 });
      expect(state()).toMatchObject({ status: 'conflict', content: 'mine', server: { content: 'theirs' } });
      expect(server.revisions).toHaveLength(1);
      // Another text: never sent again on the new counter.
      expect(server.log.filter((request) => request.startsWith('createRevision'))).toHaveLength(1);
    });

    it('creates nothing when the draft could not be saved', async () => {
      const { server, drafts, entry } = setup();
      server.failing = new NetworkError(new TypeError('offline'));
      entry.autosave.edit('mine');
      expect(await drafts.saveVersion('doc', 1)).toBeUndefined();
      expect(server.revisions).toHaveLength(1);
    });
  });

  describe('saveVersion when the draft counter moved but not the text', () => {
    /** The writer's text `mine`, saved as the draft on counter 2. */
    const saved = async (setupResult: ReturnType<typeof setup>) => {
      setupResult.entry.autosave.edit('mine');
      await wait(debounceMs);
      expect(setupResult.state()).toMatchObject({ status: 'saved', base: { content: 'mine', draftVersion: 2 } });
      return vi.spyOn(setupResult.server, 'createRevision');
    };

    it('saves the version in one tap when the counter moved alone', async () => {
      const setupResult = setup();
      const { server, drafts, state, report } = setupResult;
      const createRevision = await saved(setupResult);
      // A save of the same text on the current counter, given up by this phone, lands now: only the counter moves.
      await server.saveDraft('doc', { content: 'mine', draftVersion: 2 });
      expect(server.draft).toMatchObject({ content: 'mine', draftVersion: 3 });

      expect(await drafts.saveVersion('doc', 1)).toMatchObject({ revision: 2, content: 'mine' });
      expect(server.revisions.map((revision) => revision.content)).toEqual(['base', 'mine']);
      expect(state()).toMatchObject({ status: 'saved', content: 'mine', base: { draftVersion: 3 } });
      const [first, again] = createRevision.mock.calls.map(([, input]) => input);
      expect([first?.draftVersion, again?.draftVersion]).toEqual([2, 3]);
      // Another request: another key, so the server does not refuse it as a reuse.
      expect(again?.idempotencyKey).toEqual(expect.any(String));
      expect(again?.idempotencyKey).not.toBe(first?.idempotencyKey);
      expect(report.reportError).toHaveBeenCalledTimes(1);
    });

    it('saves the version in one tap when another device changed the text and came back to it', async () => {
      const setupResult = setup();
      const { server, drafts, state } = setupResult;
      const createRevision = await saved(setupResult);
      server.otherDevice('theirs');
      server.otherDevice('mine');

      expect(await drafts.saveVersion('doc', 1)).toMatchObject({ revision: 2, content: 'mine' });
      expect(server.revisions.map((revision) => revision.content)).toEqual(['base', 'mine']);
      expect(state()).toMatchObject({ status: 'saved', content: 'mine', base: { draftVersion: 4 } });
      expect(createRevision.mock.calls.map(([, input]) => input.draftVersion)).toEqual([2, 4]);
    });

    it('goes on when the head moved elsewhere too: the new counter on the second try, the new head on the third', async () => {
      const setupResult = setup();
      const { server, drafts, state } = setupResult;
      const createRevision = await saved(setupResult);
      // Another device, through the endpoints: saves its text, makes it a version, then saves `mine` again.
      await server.saveDraft('doc', { content: 'theirs', draftVersion: 2 });
      // Called on the prototype, so that the spy records only the phone's requests.
      await FakeApi.prototype.createRevision.call(server, 'doc', {
        draftVersion: 3,
        baseRevision: 1,
        idempotencyKey: newId(),
      });
      await server.saveDraft('doc', { content: 'mine', draftVersion: 3 });
      expect(server.document).toMatchObject({ revision: 2, content: 'theirs' });
      expect(server.draft).toEqual({ content: 'mine', draftVersion: 4, baseRevision: 2 });

      expect(await drafts.saveVersion('doc', 1)).toMatchObject({ revision: 3, content: 'mine', savedRevision: 3 });
      expect(server.revisions.map((revision) => revision.content)).toEqual(['base', 'theirs', 'mine']);
      expect(state()).toMatchObject({ status: 'saved', content: 'mine', base: { draftVersion: 4 } });
      const requests = createRevision.mock.calls.map(([, input]) => input);
      expect(requests.map(({ draftVersion, baseRevision }) => [draftVersion, baseRevision])).toEqual([
        [2, 1],
        [4, 1],
        [4, 2],
      ]);
      expect(new Set(requests.map((request) => request.idempotencyKey)).size).toBe(3);
    });

    it('sends the same-text retry again as it was when its answer was lost', async () => {
      const setupResult = setup();
      const { server, drafts } = setupResult;
      const createRevision = await saved(setupResult);
      server.otherDevice('mine');
      // The retry on the new counter is applied by the server, and its answer is lost.
      server.lostVersionAnswers = 1;
      const error: unknown = await drafts.saveVersion('doc', 1).catch((caught: unknown) => caught);
      expect(isServerUnreachable(error)).toBe(true);
      expect(server.revisions.map((revision) => revision.content)).toEqual(['base', 'mine']);

      expect(await drafts.saveVersion('doc', 1)).toMatchObject({ revision: 2, content: 'mine', savedRevision: 2 });
      const [first, retry, again] = createRevision.mock.calls.map(([, input]) => input);
      expect(first).toMatchObject({ draftVersion: 2, baseRevision: 1 });
      expect(retry).toEqual({ draftVersion: 3, baseRevision: 1, idempotencyKey: expect.any(String) });
      expect(retry?.idempotencyKey).not.toBe(first?.idempotencyKey);
      expect(again).toEqual(retry);
      expect(createRevision).toHaveBeenCalledTimes(3);
      expect(server.revisions.map((revision) => revision.content)).toEqual(['base', 'mine']);
    });

    it('stops after three tries when every answer is a conflict on the same text', async () => {
      const setupResult = setup();
      const { server, drafts } = setupResult;
      const createRevision = await saved(setupResult);
      // Each request finds the counter moved again.
      createRevision.mockImplementation((id, input) => {
        server.otherDevice('mine');
        return FakeApi.prototype.createRevision.call(server, id, input);
      });

      await expect(drafts.saveVersion('doc', 1)).rejects.toMatchObject({
        status: 409,
        body: { code: 'draft_conflict' },
      });
      expect(createRevision).toHaveBeenCalledTimes(3);
      expect(server.revisions).toHaveLength(1);
    });
  });

  describe('saveVersion after a lost answer', () => {
    /** The writer saved `mine` as a version: the server made it, and its answer was lost. */
    const lost = async (setupResult: ReturnType<typeof setup>) => {
      const { server, drafts, entry } = setupResult;
      const createRevision = vi.spyOn(server, 'createRevision');
      entry.autosave.edit('mine');
      server.lostVersionAnswers = 1;
      const error: unknown = await drafts.saveVersion('doc', 1).catch((caught: unknown) => caught);
      expect(isServerUnreachable(error)).toBe(true);
      expect(server.revisions.map((revision) => revision.content)).toEqual(['base', 'mine']);
      return createRevision;
    };

    it('sends the same request again: the version that exists is the answer, whatever another device did', async () => {
      const setupResult = setup();
      const { server, drafts, state, documents } = setupResult;
      const createRevision = await lost(setupResult);
      server.otherDevice('theirs');
      server.otherVersion('theirs');
      server.document.draft = { ...server.draft, baseRevision: 3 };

      const saved = await drafts.saveVersion('doc', 1);
      expect(saved).toMatchObject({ revision: 3, savedRevision: 2, draft: { content: 'theirs', draftVersion: 3 } });
      expect(server.revisions.map((revision) => revision.content)).toEqual(['base', 'mine', 'theirs']);
      // The draft moved elsewhere, and the local text is in the version: the newer draft is taken, as a read would.
      expect(state()).toMatchObject({ status: 'saved', content: 'theirs' });
      expect(documents.at(-1)).toMatchObject({ revision: 3, draft: { draftVersion: 3 } });
      const [first, again] = createRevision.mock.calls.map(([, input]) => input);
      expect(first).toEqual({ draftVersion: 2, baseRevision: 1, idempotencyKey: expect.any(String) });
      expect(again).toEqual(first);
    });

    it('sends the same key and base again until an answer, then takes a new key', async () => {
      const setupResult = setup();
      const { server, drafts, entry } = setupResult;
      const createRevision = await lost(setupResult);
      server.failing = new NetworkError(new TypeError('offline'));
      await expect(drafts.saveVersion('doc', 1)).rejects.toBeInstanceOf(NetworkError);
      server.failing = undefined;
      await drafts.saveVersion('doc', 1);
      entry.autosave.edit('mine and more');
      await drafts.saveVersion('doc', 2);
      const [lostOne, offline, replay, more] = createRevision.mock.calls.map(([, input]) => input);
      expect(offline).toEqual(lostOne);
      expect(replay).toEqual(lostOne);
      expect(more?.idempotencyKey).not.toBe(lostOne?.idempotencyKey);
      expect(server.revisions.map((revision) => revision.content)).toEqual(['base', 'mine', 'mine and more']);
    });

    it('takes a new key for a retry on a new head, when the lost request never arrived', async () => {
      const { server, drafts, entry } = setup();
      entry.autosave.edit('mine');
      await wait(debounceMs);
      server.failing = new NetworkError(new TypeError('offline'));
      await expect(drafts.saveVersion('doc', 1)).rejects.toBeInstanceOf(NetworkError);
      server.failing = undefined;
      server.otherVersion('a version from elsewhere');
      const createRevision = vi.spyOn(server, 'createRevision');
      expect(await drafts.saveVersion('doc', 1)).toMatchObject({ revision: 3, content: 'mine' });
      const [first, retry] = createRevision.mock.calls.map(([, input]) => input);
      expect([first?.baseRevision, retry?.baseRevision]).toEqual([1, 2]);
      expect(retry?.idempotencyKey).not.toBe(first?.idempotencyKey);
    });

    it('is a conflict when the writer typed more and the draft moved elsewhere', async () => {
      const setupResult = setup();
      const { server, drafts, entry, state } = setupResult;
      await lost(setupResult);
      server.otherDevice('theirs');
      entry.autosave.edit('mine and more');
      expect(await drafts.saveVersion('doc', 1)).toBeUndefined();
      expect(state()).toMatchObject({ status: 'conflict', content: 'mine and more', server: { content: 'theirs' } });
      expect(server.revisions).toHaveLength(2);
    });

    it('keeps the text typed while the replay was on its way, as a conflict with a draft from elsewhere', async () => {
      const setupResult = setup();
      const { server, drafts, entry, state } = setupResult;
      await lost(setupResult);
      server.otherDevice('theirs');
      server.paused = true;
      const saving = drafts.saveVersion('doc', 1);
      await wait();
      entry.autosave.edit('mine and more');
      server.release();
      server.paused = false;
      expect(await saving).toMatchObject({ savedRevision: 2 });
      await wait(debounceMs);
      expect(state()).toMatchObject({ status: 'conflict', content: 'mine and more', server: { content: 'theirs' } });
      expect(server.draft.content).toBe('theirs');
    });

    it('is refused by the server with the same key on another request, which records nothing', async () => {
      const { server } = setup();
      server.otherDevice('mine');
      const request = { draftVersion: 2, baseRevision: 1, idempotencyKey: newId() };
      await expect(server.createRevision('doc', { ...request, baseRevision: 0 })).rejects.toMatchObject({
        status: 409,
      });
      expect(server.versionKeys.size).toBe(0);
      await server.createRevision('doc', request);
      await expect(server.createRevision('doc', { ...request, name: 'other' })).rejects.toMatchObject({ status: 422 });
      expect(server.revisions).toHaveLength(2);
    });
  });

  describe('restore', () => {
    const old = { title: 'Old title', content: 'an old text' };

    it('keeps the text it replaces as a version, then puts the old one in the editor as the draft', async () => {
      const { server, drafts, entry, state } = setup();
      entry.autosave.edit('today');
      expect(await drafts.restore('doc', old, server.read())).toEqual({ kind: 'restored' });
      expect(server.revisions.at(-1)).toMatchObject({ revision: 2, content: 'today', name: 'Before restore — 16 Nov' });
      expect(state()).toMatchObject({ status: 'unsaved', content: 'an old text' });
      expect(entry.title.getSnapshot().value).toBe('Old title');
      await wait(debounceMs);
      expect(server.draft.content).toBe('an old text');
      expect(server.document.title).toBe('Old title');
      expect(server.revisions).toHaveLength(2);
    });

    it('needs no version when the text on screen is the head revision', async () => {
      const { server, drafts, state } = setup();
      expect(await drafts.restore('doc', old, server.read())).toEqual({ kind: 'restored' });
      expect(state().content).toBe('an old text');
      expect(server.revisions).toHaveLength(1);
    });

    it('restores nothing when the text cannot be kept first, and leaves the editor untouched', async () => {
      const { server, drafts, entry, state } = setup();
      server.failing = new NetworkError(new TypeError('offline'));
      entry.autosave.edit('today');
      expect(await drafts.restore('doc', old, server.read())).toMatchObject({ kind: 'failed' });
      expect(state().content).toBe('today');
      expect(entry.title.getSnapshot().value).toBe('');
      server.failing = undefined;
      await wait(30_000);
      expect(server.draft.content).toBe('today');
    });

    it('keeps the text and restores when the draft counter moved but not the text', async () => {
      const { server, drafts, entry, state } = setup();
      entry.autosave.edit('today');
      await wait(debounceMs);
      server.otherDevice('theirs');
      server.otherDevice('today');
      expect(await drafts.restore('doc', old, server.read())).toEqual({ kind: 'restored' });
      expect(server.revisions.at(-1)).toMatchObject({ revision: 2, content: 'today', name: 'Before restore — 16 Nov' });
      expect(state()).toMatchObject({ status: 'unsaved', content: 'an old text' });
      await wait(debounceMs);
      expect(server.draft.content).toBe('an old text');
    });

    it('restores nothing when the draft moved elsewhere while the text was being kept', async () => {
      const { server, drafts, entry, state } = setup();
      entry.autosave.edit('today');
      await wait(debounceMs);
      server.otherDevice('theirs');
      expect(await drafts.restore('doc', old, server.read())).toMatchObject({ kind: 'failed' });
      expect(state()).toMatchObject({ status: 'conflict', content: 'today' });
    });

    it('works from the history opened without an editor, which then shows the restored text', async () => {
      const { server, drafts, leave } = setup();
      leave();
      await wait();
      expect(drafts.get('doc')).toBeUndefined();
      // The history opens an entry from the document it loaded, restores, then shows the editor.
      const entry = drafts.open(server.read());
      expect(await drafts.restore('doc', old, server.read())).toEqual({ kind: 'restored' });
      await wait();
      expect(drafts.open(server.read())).toBe(entry);
      drafts.hold('doc');
      await wait(debounceMs);
      expect(entry.autosave.getSnapshot()).toMatchObject({ status: 'saved', content: 'an old text' });
    });

    it('opened from the history over an editor, leaves the entry to be dropped once the editor leaves', async () => {
      const { server, drafts, leave } = setup();
      drafts.open(server.read());
      leave();
      await wait();
      expect(drafts.get('doc')).toBeUndefined();
    });

    it('is refused while a conflict holds the text, which stays', async () => {
      const context = setup();
      await conflict(context);
      expect(context.drafts.canRestore('doc')).toBe(false);
      expect(await context.drafts.restore('doc', old, context.server.read())).toEqual({ kind: 'refused' });
      expect(context.state().content).toBe('mine');
    });
  });

  describe('a newer draft read from the server', () => {
    it('never replaces unsaved text', async () => {
      const { server, drafts, entry, state } = setup();
      entry.autosave.edit('mine, not sent yet');
      server.otherDevice('theirs');
      drafts.read(server.read());
      expect(state().content).toBe('mine, not sent yet');
      await wait(debounceMs);
      expect(state()).toMatchObject({ status: 'conflict', content: 'mine, not sent yet' });
      expect(server.draft.content).toBe('theirs');
    });

    it('replaces a saved text with nothing pending', () => {
      const { server, drafts, state } = setup();
      server.otherDevice('theirs');
      drafts.read(server.read());
      expect(state()).toMatchObject({ status: 'saved', content: 'theirs' });
    });
  });

  describe('a document with no version yet (revision 0)', () => {
    const draftOnly = () => setup('', FakeApi.draftOnly());

    it('opens on its empty draft, and autosaves the text without making a version', async () => {
      const { server, entry, state } = draftOnly();
      expect(state()).toMatchObject({ status: 'saved', content: '' });
      entry.autosave.edit('first words');
      await wait(debounceMs);
      expect(state()).toMatchObject({ status: 'saved', content: 'first words' });
      expect(server.document).toMatchObject({
        revision: 0,
        content: '',
        draft: { content: 'first words', draftVersion: 2, baseRevision: null },
      });
      expect(server.revisions).toEqual([]);
    });

    it('"Save version" makes nothing of an empty draft, then makes revision 1 on no base', async () => {
      const { server, drafts, entry, state } = draftOnly();
      const createRevision = vi.spyOn(server, 'createRevision');
      expect(await drafts.saveVersion('doc', 0)).toMatchObject({ revision: 0, content: '' });
      expect(server.revisions).toEqual([]);

      entry.autosave.edit('first words');
      const saved = await drafts.saveVersion('doc', 0);
      expect(saved).toMatchObject({ revision: 1, content: 'first words', draft: { baseRevision: 1 } });
      expect(server.revisions).toEqual([{ revision: 1, content: 'first words', name: undefined }]);
      expect(createRevision.mock.calls.map(([, input]) => input.baseRevision)).toEqual([null, null]);
      expect(state()).toMatchObject({ status: 'saved', content: 'first words' });
    });

    it('"Keep mine" keeps the other device\'s text as revision 1, then saves mine', async () => {
      const context = draftOnly();
      await conflict(context);
      await context.drafts.keepMine('doc');
      await wait();
      expect(context.server.revisions.map((revision) => revision.content)).toEqual(['theirs']);
      expect(context.server.overwritten).toEqual([{ text: 'theirs', kept: true }]);
      expect(context.state()).toMatchObject({ status: 'saved', content: 'mine' });
      expect(context.server.draft.content).toBe('mine');
    });
  });
});
