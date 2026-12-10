import type { CreateDraftDocumentInput, CreateRevisionInput, Document, SaveDraftInput } from '@reviewr/shared';
import type { QueryClient } from '@tanstack/react-query';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys, reachability } from '../api';
import { createQueryClient } from '../queryClient';
import {
  abandonAutosave,
  blankDocument,
  discardAutosave,
  discardVersion,
  entryOf,
  queueVersion,
  useAutosave,
  useAutosaveGuard,
  useQueuedVersions,
} from './useAutosave';

const fetchMock = vi.mocked(fetch);

const reply = (status: number, body?: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: () => (body === undefined ? Promise.reject(new Error('No body')) : Promise.resolve(structuredClone(body))),
  }) as unknown as Response;

/** The one document on the server, at revision 2. */
let server: Document;
/** The versions the server made: name and text. */
let versions: { name: string | null; content: string }[];
/** While set, every request answers 503: the server cannot be reached. */
let unreachable: boolean;
/** While set, every version request is refused for good (413, too large). */
let refuseVersions: boolean;
/** While set, every version request answers this status without the API's code, as a proxy would. */
let uncodedVersions: 404 | 410 | undefined;
/** Whether the document exists on the server: a page not created yet does not. */
let exists: boolean;
/** While set, the answer of the next version request is lost, although the server made the version. */
let loseNextVersion: boolean;
/** The revision each idempotency key saved, as the API records it. */
let keys: Map<string, number>;
let calls: { method: string; path: string; body: unknown }[];
let queryClient: QueryClient;

/** The API's rules for `PUT /documents/:id/draft` and `POST /documents/:id/revisions`. */
const fakeApi = (method: string, path: string, body: unknown): Response => {
  if (unreachable) return reply(503, { statusCode: 503, message: 'Unavailable' });
  if (method === 'POST' && path === '/documents' && !exists) {
    const { id, content } = body as CreateDraftDocumentInput;
    exists = true;
    server = { ...server, id, revision: 0, content: '', draft: { content, draftVersion: 1, baseRevision: null } };
    return reply(200, server);
  }
  if (!exists)
    return reply(404, {
      statusCode: 404,
      error: 'Not Found',
      code: 'document_not_found',
      message: 'Document not found',
    });
  const draft = server.draft ?? { content: server.content, draftVersion: 1, baseRevision: null };
  if (method === 'PUT' && path === '/documents/doc/draft') {
    const input = body as SaveDraftInput;
    if (draft.content === input.content) return reply(200, draft);
    if (draft.draftVersion !== input.draftVersion) {
      return reply(409, { statusCode: 409, message: 'Conflict', code: 'draft_conflict', draft });
    }
    server = { ...server, draft: { ...draft, content: input.content, draftVersion: draft.draftVersion + 1 } };
    return reply(200, server.draft);
  }
  if (method === 'POST' && path === '/documents/doc/revisions') {
    if (refuseVersions) return reply(413, { statusCode: 413, message: 'Too large' });
    if (uncodedVersions !== undefined) return reply(uncodedVersions, { statusCode: uncodedVersions, message: 'x' });
    const input = body as CreateRevisionInput;
    const saved = keys.get(input.idempotencyKey ?? '');
    if (saved !== undefined) return reply(200, { ...server, savedRevision: saved });
    if (draft.draftVersion !== input.draftVersion) {
      return reply(409, { statusCode: 409, message: 'Conflict', code: 'draft_conflict', draft });
    }
    if (server.revision !== (input.baseRevision ?? 0)) {
      return reply(409, { statusCode: 409, message: 'Conflict', code: 'stale_revision', revision: server.revision });
    }
    versions.push({ name: input.name ?? null, content: draft.content });
    const revision = server.revision + 1;
    server = { ...server, revision, content: draft.content, draft: { ...draft, baseRevision: revision } };
    keys.set(input.idempotencyKey ?? '', revision);
    if (loseNextVersion) {
      loseNextVersion = false;
      return reply(503, { statusCode: 503, message: 'Unavailable' });
    }
    return reply(200, { ...server, savedRevision: revision });
  }
  return reply(404, { statusCode: 404, message: 'Not found' });
};

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

/** An editor of the document: its machine, and the versions it holds. */
const openEditor = (document: Document = server, create = false) =>
  renderHook(() => ({ autosave: useAutosave(document, create), versions: useQueuedVersions(document.id) }), {
    wrapper,
  });

/** Lets `ms` go by, and every answer that follows. */
const elapse = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

const versionRequests = () => calls.filter((call) => call.method === 'POST' && call.path.endsWith('/revisions'));

/** A version refused for good, then a later text saved as the draft: the machine is `saved`, the version held. */
const holdOne = async () => {
  const editor = openEditor();
  refuseVersions = true;
  act(() => {
    editor.result.current.autosave.autosave.edit('too large a version');
    queueVersion(queryClient, 'doc', 'too large a version', 'Big');
    editor.result.current.autosave.autosave.edit('the text after it');
  });
  editor.unmount();
  await elapse();
  expect(server.draft?.content).toBe('the text after it');
  expect(entryOf(queryClient, 'doc')?.autosave.getSnapshot().status).toBe('saved');
  refuseVersions = false;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  server = {
    id: 'doc',
    title: 'Title',
    revision: 2,
    content: 'the head',
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-02T10:00:00.000Z',
    draft: { content: 'the head', draftVersion: 3, baseRevision: 2 },
  };
  versions = [];
  unreachable = false;
  refuseVersions = false;
  uncodedVersions = undefined;
  exists = true;
  loseNextVersion = false;
  keys = new Map();
  calls = [];
  queryClient = createQueryClient();
  queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  queryClient.setQueryData(queryKeys.document('doc'), server);
  queryClient.setQueryData(queryKeys.revisions('doc'), []);
  fetchMock.mockImplementation((input, init) => {
    const method = init?.method ?? 'GET';
    const path = new URL(input instanceof Request ? input.url : input.toString(), 'http://localhost').pathname.replace(
      /^\/api/,
      '',
    );
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, path, body });
    return Promise.resolve(fakeApi(method, path, body));
  });
});

afterEach(() => {
  vi.useRealTimers();
  reachability.reportSuccess();
  fetchMock.mockReset();
});

describe('the registry’s queue of versions', () => {
  it('keeps an entry whose version waits after its editor left, then sends it once the server answers', async () => {
    unreachable = true;
    const editor = openEditor();
    act(() => {
      editor.result.current.autosave.autosave.edit('a version typed offline');
      expect(queueVersion(queryClient, 'doc', 'a version typed offline', 'Offline')).toBe(true);
    });
    editor.unmount();
    await elapse();
    expect(entryOf(queryClient, 'doc')?.autosave.getSnapshot()).toMatchObject({
      status: 'retrying',
      versions: { waiting: 1, head: 2 },
    });

    // Every retry fails: the entry stays, whatever the time.
    await elapse(120_000);
    expect(entryOf(queryClient, 'doc')).toBeDefined();
    expect(versionRequests()).toEqual([]);

    unreachable = false;
    await elapse(30_000);
    expect(versions).toEqual([{ name: 'Offline', content: 'a version typed offline' }]);
    // In the cache as after the editor's own "Save version": the head, the draft, and the history read again.
    expect(queryClient.getQueryData<Document>(queryKeys.document('doc'))).toMatchObject({
      revision: 3,
      content: 'a version typed offline',
      draft: { content: 'a version typed offline', draftVersion: 4 },
    });
    expect(queryClient.getQueryState(queryKeys.revisions('doc'))?.isInvalidated).toBe(true);
    // Saved, nothing held: the entry goes, as any machine whose editor was left.
    expect(entryOf(queryClient, 'doc')).toBeUndefined();
  });

  it('keeps an entry whose version is held behind a saved draft, finds it again, and drops it only on discard', async () => {
    await holdOne();
    const entry = entryOf(queryClient, 'doc');
    expect(entry).toBeDefined();

    // `discardAutosave` given no version: the registry keeps a held version the writer was not shown. The recovery page
    // of a deleted document passes the versions it shows (see `QueuedVersions.spec.tsx`).
    discardAutosave(queryClient, 'doc');
    expect(entryOf(queryClient, 'doc')).toBe(entry);

    // Reopened: the same machine, and the held version with its text and name.
    const editor = openEditor();
    expect(entryOf(queryClient, 'doc')).toBe(entry);
    const [held] = editor.result.current.versions.held;
    expect(editor.result.current.versions).toEqual({
      waiting: [],
      held: [{ id: held?.id, text: 'too large a version', name: 'Big', reason: 'refused' }],
    });
    editor.unmount();
    await elapse();
    expect(entryOf(queryClient, 'doc')).toBe(entry);

    // Read with no editor shown, then discarded: the entry goes.
    const reader = renderHook(() => useQueuedVersions('doc'), { wrapper });
    expect(reader.result.current.held).toHaveLength(1);
    act(() => discardVersion(queryClient, 'doc', held?.id ?? ''));
    expect(reader.result.current.held).toEqual([]);
    await elapse();
    expect(entryOf(queryClient, 'doc')).toBeUndefined();
  });

  it('warns on closing the page while a version waits or is held', async () => {
    renderHook(() => useAutosaveGuard(), { wrapper });
    const unload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    await holdOne();
    expect(unload()).toBe(true);

    const [held] = entryOf(queryClient, 'doc')?.versions.getSnapshot().held ?? [];
    act(() => discardVersion(queryClient, 'doc', held?.id ?? ''));
    await elapse();
    expect(unload()).toBe(false);

    unreachable = true;
    const editor = openEditor();
    act(() => {
      queueVersion(queryClient, 'doc', 'another version');
    });
    expect(unload()).toBe(true);
    editor.unmount();
    unreachable = false;
    await elapse(30_000);
    expect(unload()).toBe(false);
  });

  it('loses the queue in a crash ("dispose all"): abandoned between two retries, nothing is sent after it', async () => {
    unreachable = true;
    const editor = openEditor();
    act(() => {
      queueVersion(queryClient, 'doc', 'queued before the crash');
    });
    await elapse();
    abandonAutosave(queryClient);
    expect(entryOf(queryClient, 'doc')).toBeUndefined();
    editor.unmount();
    unreachable = false;
    calls = [];
    await elapse(120_000);
    expect(calls).toEqual([]);
  });

  it('queues a version on a page whose document does not exist yet, and sends it only once the document is created', async () => {
    exists = false;
    queryClient.removeQueries({ queryKey: queryKeys.document('doc') });
    const page = openEditor(blankDocument('doc'), true);
    expect(queueVersion(queryClient, 'unknown', 'a text')).toBe(false);
    act(() => {
      page.result.current.autosave.autosave.edit('a first text');
      expect(queueVersion(queryClient, 'doc', 'a first text', 'First')).toBe(true);
    });
    expect(page.result.current.versions.waiting).toHaveLength(1);

    // The machine's own save creates the document first; the version follows, on head 0.
    await elapse(1000);
    expect(calls.filter((call) => call.method !== 'GET').map((call) => `${call.method} ${call.path}`)).toEqual([
      'POST /documents',
      'PUT /documents/doc/draft',
      'POST /documents/doc/revisions',
    ]);
    expect(versionRequests().map((call) => call.body)).toEqual([
      expect.objectContaining({ name: 'First', baseRevision: null }),
    ]);
    expect(versions).toEqual([{ name: 'First', content: 'a first text' }]);
    expect(server.revision).toBe(1);
    expect(page.result.current.versions.waiting).toEqual([]);
  });

  it('sends nothing for a version queued on a blank page that is never created', async () => {
    exists = false;
    queryClient.removeQueries({ queryKey: queryKeys.document('doc') });
    const page = openEditor(blankDocument('doc'), true);
    act(() => {
      page.result.current.autosave.autosave.edit('a first text');
      queueVersion(queryClient, 'doc', 'a first text');
      page.result.current.autosave.autosave.edit('');
    });
    await elapse(60_000);
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([]);
    // The version is still listed, with its text.
    expect(page.result.current.versions.waiting.map((version) => version.text)).toEqual(['a first text']);
  });

  it('sends a version request whose answer was lost again under the same key: one version', async () => {
    const editor = openEditor();
    loseNextVersion = true;
    act(() => {
      editor.result.current.autosave.autosave.edit('a version');
      queueVersion(queryClient, 'doc', 'a version');
    });
    await elapse(30_000);
    const requests = versionRequests().map((call) => call.body as CreateRevisionInput);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(versions).toEqual([{ name: null, content: 'a version' }]);
    expect(editor.result.current.versions).toEqual({ waiting: [], held: [] });
  });

  it.each([404, 410] as const)(
    'keeps a version waiting while its request answers a %i without the API’s code, then sends it again',
    async (code) => {
      const editor = openEditor();
      uncodedVersions = code;
      act(() => {
        editor.result.current.autosave.autosave.edit('a version');
        queueVersion(queryClient, 'doc', 'a version', 'Kept');
      });
      await elapse(10_000);
      expect(versionRequests().length).toBeGreaterThan(1);
      expect(editor.result.current.versions.held).toEqual([]);
      expect(editor.result.current.versions.waiting).toHaveLength(1);
      expect(entryOf(queryClient, 'doc')?.autosave.getSnapshot()).toMatchObject({ status: 'retrying' });
      expect(entryOf(queryClient, 'doc')?.deleted).toBe(false);

      uncodedVersions = undefined;
      await elapse(30_000);
      const keys = new Set(versionRequests().map((call) => (call.body as CreateRevisionInput).idempotencyKey));
      expect(keys.size).toBe(1);
      expect(versions).toEqual([{ name: 'Kept', content: 'a version' }]);
      expect(editor.result.current.versions).toEqual({ waiting: [], held: [] });
    },
  );

  it('reads a version queued in an entry created after the reader mounted', async () => {
    const reader = renderHook(() => useQueuedVersions('doc'), { wrapper });
    expect(reader.result.current).toEqual({ waiting: [], held: [] });
    unreachable = true;
    openEditor();
    act(() => {
      queueVersion(queryClient, 'doc', 'queued after the reader');
    });
    await elapse();
    expect(reader.result.current.waiting.map((version) => version.text)).toEqual(['queued after the reader']);
  });

  it('reads the new entry’s queue after the document’s entry was dropped and created again', async () => {
    const reader = renderHook(() => useQueuedVersions('doc'), { wrapper });
    await holdOne();
    const first = entryOf(queryClient, 'doc');
    const [held] = reader.result.current.held;
    expect(held?.text).toBe('too large a version');
    act(() => discardVersion(queryClient, 'doc', held?.id ?? ''));
    await elapse();
    expect(entryOf(queryClient, 'doc')).toBeUndefined();

    unreachable = true;
    openEditor();
    expect(entryOf(queryClient, 'doc')).not.toBe(first);
    act(() => {
      queueVersion(queryClient, 'doc', 'in the new entry');
    });
    await elapse();
    expect(reader.result.current).toEqual({
      waiting: [expect.objectContaining({ text: 'in the new entry' })],
      held: [],
    });
  });
});
