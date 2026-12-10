import type { CreateRevisionInput, Document, SaveDraftInput } from '@reviewr/shared';
import type { QueryClient } from '@tanstack/react-query';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys, reachability } from '../api';
import { useAutosaveGuard } from '../autosave/useAutosave';
import { createQueryClient } from '../queryClient';
import { DocumentView } from './DocumentView';

const fetchMock = vi.mocked(fetch);

const reply = (status: number, body?: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: () => (body === undefined ? Promise.reject(new Error('No body')) : Promise.resolve(structuredClone(body))),
  }) as unknown as Response;

let document: Document;
let versions: [string | null, string][];
/** Answers a request instead of the server while it returns a response: 503 for an unreachable server. */
let fail: (method: string, path: string) => Response | undefined;
/** While set, requests wait for `answerHeld`. */
let holding: boolean;
let held: (() => void)[];
const answerHeld = async () => {
  holding = false;
  for (const answer of held.splice(0)) answer();
  await elapse();
};

/** The API's rules for the draft and the revisions of one document. */
const fakeApi = (method: string, path: string, body: unknown): Response => {
  const { draft } = document;
  if (draft === undefined) throw new Error('No draft');
  if (method === 'GET' && path.endsWith('/revisions')) return reply(200, []);
  if (method === 'GET') return reply(200, document);
  if (method === 'PUT') {
    const input = body as SaveDraftInput;
    if (draft.content === input.content) return reply(200, draft);
    if (draft.draftVersion !== input.draftVersion) {
      return reply(409, { statusCode: 409, message: 'Conflict', code: 'draft_conflict', draft });
    }
    document = { ...document, draft: { ...draft, content: input.content, draftVersion: draft.draftVersion + 1 } };
    return reply(200, document.draft);
  }
  const input = body as CreateRevisionInput;
  document = { ...document, revision: document.revision + 1, content: draft.content };
  versions.push([input.name ?? null, draft.content]);
  return reply(200, document);
};

let queryClient: QueryClient;

const Harness = () => {
  useAutosaveGuard();
  return <DocumentView id="doc-1" onDeleted={() => {}} onGoBack={() => {}} onOpen={() => {}} />;
};

const open = () =>
  render(
    <QueryClientProvider client={queryClient}>
      <Harness />
    </QueryClientProvider>,
  );

const elapse = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const textarea = () => screen.getByPlaceholderText<HTMLTextAreaElement>('Start writing…');
const type = (value: string) => fireEvent.change(textarea(), { target: { value } });
const saveButton = () => screen.getByRole('button', { name: 'Save version' });
/** Saves a version named `name` through the name field. */
const saveNamed = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'Name this version' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Version name' }), { target: { value: name } });
  fireEvent.submit(screen.getByRole('textbox', { name: 'Version name' }));
};
/** The toolbar's status. */
const status = () => screen.getAllByRole('status')[0]?.textContent;
/** Lets the autosave's backoff send the waiting versions again. */
const retry = () => elapse(60_000);
const unload = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event;
};
const down = () => {
  fail = () => reply(503);
};
const back = () => {
  fail = () => undefined;
};
/** The answer of the API for a document that does not exist (see `@reviewr/shared`'s errors). */
const documentNotFound = () =>
  reply(404, { statusCode: 404, message: 'Document doc-1 not found', code: 'document_not_found' });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  window.localStorage.clear();
  const content = 'Once upon a tide.';
  document = {
    id: 'doc-1',
    title: 'The lighthouse keeper',
    revision: 2,
    content,
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-02T10:00:00.000Z',
    draft: { content, draftVersion: 3, baseRevision: 2 },
  };
  versions = [];
  holding = false;
  held = [];
  back();
  queryClient = createQueryClient();
  queryClient.setDefaultOptions({ queries: { refetchOnWindowFocus: false, retry: false, staleTime: Infinity } });
  queryClient.setQueryData(queryKeys.document('doc-1'), document);
  fetchMock.mockImplementation((input, init) => {
    const method = init?.method ?? 'GET';
    const path = new URL(input instanceof Request ? input.url : input.toString(), 'http://localhost').pathname;
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const answer = () => fail(method, path) ?? fakeApi(method, path, body);
    if (holding) return new Promise<Response>((resolve) => held.push(() => resolve(answer())));
    return Promise.resolve(answer());
  });
});

afterEach(async () => {
  cleanup();
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  reachability.reportSuccess();
  fetchMock.mockReset();
});

describe('"Save version" through the queue of versions', () => {
  it('waits while the server is unreachable, and is created once it is back, with its name, without another click', async () => {
    open();
    down();
    type('Once upon a tide. The keeper woke.');
    saveNamed('Dawn');
    await elapse();
    expect(versions).toEqual([]);
    expect(status()).toBe('Not saved · retrying · 1 version waiting for the server');
    // The name field closes and the writer goes back to the text, as when the server answers.
    expect(screen.queryByRole('textbox', { name: 'Version name' })).toBeNull();
    expect(window.document.activeElement).toBe(textarea());
    // No notice: the status and the list say what waits.
    expect(screen.queryByText(/Version not saved|version (could not be|was not) saved/i)).toBeNull();
    expect(screen.getByText('Show the version waiting for the server')).toBeTruthy();
    expect(unload().defaultPrevented).toBe(true);

    back();
    await retry();
    expect(versions).toEqual([['Dawn', 'Once upon a tide. The keeper woke.']]);
    expect(status()).toBe('Saved · revision 3');
    expect(screen.queryByText('Show the version waiting for the server')).toBeNull();
    expect(unload().defaultPrevented).toBe(false);
  });

  it('queues each text clicked while the server is unreachable, in order, and creates them all once it is back', async () => {
    open();
    down();
    type('One.');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    type('One. Two.');
    fireEvent.click(saveButton());
    type('One. Two. Three, not a version.');
    await elapse();
    expect(status()).toBe('Not saved · retrying · 2 versions waiting for the server');

    back();
    await retry();
    expect(versions).toEqual([
      [null, 'One.'],
      [null, 'One. Two.'],
    ]);
    expect(document.draft?.content).toBe('One. Two. Three, not a version.');
    expect(textarea().value).toBe('One. Two. Three, not a version.');
    expect(status()).toBe('Draft saved · changed since revision 4');
  });

  it('makes one version of a text clicked twice, whatever the second name', async () => {
    open();
    down();
    type('Once upon a tide. The keeper woke.');
    fireEvent.click(screen.getByRole('button', { name: 'Name this version' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Version name' }), { target: { value: 'Dawn' } });
    // An unnamed click, then the named one, before the page renders again.
    act(() => {
      saveButton().click();
      screen.getByRole('button', { name: 'Save' }).click();
    });
    await elapse();
    expect(status()).toBe('Not saved · retrying · 1 version waiting for the server');
    // That text is already waiting: the button and the name field are disabled, and Ctrl+S adds nothing.
    expect(saveButton()).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Name this version' })).toHaveProperty('disabled', true);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await elapse();
    expect(status()).toBe('Not saved · retrying · 1 version waiting for the server');

    back();
    await retry();
    expect(versions).toEqual([[null, 'Once upon a tide. The keeper woke.']]);
    expect(saveButton()).toHaveProperty('disabled', true);
  });

  it('saves the head’s text again as a newer version when another version waits before it', async () => {
    open();
    down();
    type('Once upon a tide. The keeper woke.');
    fireEvent.click(saveButton());
    await elapse();
    // Back to the head's text: after the waiting version, it is a new version again.
    type('Once upon a tide.');
    expect(saveButton()).toHaveProperty('disabled', false);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await elapse();
    // The text on screen is the draft the server confirmed; the two versions wait.
    expect(status()).toBe('Retrying · 2 versions waiting for the server');

    back();
    await retry();
    expect(versions).toEqual([
      [null, 'Once upon a tide. The keeper woke.'],
      [null, 'Once upon a tide.'],
    ]);
    expect(status()).toBe('Saved · revision 4');
  });

  it('from a saved draft, says "Saving version…" while the request is out, then the revision, with nothing in between', async () => {
    open();
    type('Once upon a tide. The keeper woke.');
    await elapse(1000);
    const seen: string[] = [];
    const record = () => {
      const text = status() ?? '';
      if (seen.at(-1) !== text) seen.push(text);
    };
    const observer = new MutationObserver(record);
    observer.observe(screen.getAllByRole('status')[0] as Node, { subtree: true, characterData: true, childList: true });
    record();
    holding = true;
    fireEvent.click(saveButton());
    await elapse();
    expect(status()).toBe('Saving version…');
    await answerHeld();
    await elapse();
    observer.disconnect();
    expect(seen).toEqual(['Draft saved · changed since revision 2', 'Saving version…', 'Saved · revision 3']);
  });

  it('lists a version the server refuses, with its reason, and goes on with the one waiting after it', async () => {
    open();
    down();
    type('Once upon a tide. A text the server refuses as a version.');
    saveNamed('Too big');
    await elapse();
    type('Once upon a tide. Shorter.');
    fireEvent.click(saveButton());
    await elapse();
    expect(status()).toBe('Not saved · retrying · 2 versions waiting for the server');

    // Back, refusing the first version request only.
    let refusals = 1;
    fail = (method) =>
      method === 'POST' && refusals-- > 0 ? reply(413, { statusCode: 413, message: 'Payload too large' }) : undefined;
    await retry();
    expect(versions).toEqual([[null, 'Once upon a tide. Shorter.']]);
    expect(screen.getByText('The server refused this version: it is not in the history.')).toBeTruthy();
    expect(screen.getByText('Version “Too big”')).toBeTruthy();
    // The held version is listed below, not in the status.
    expect(status()).toBe('Saved · revision 3');
    expect(unload().defaultPrevented).toBe(true);
  });

  it('holds the version when another device changed the draft, and shows the conflict', async () => {
    open();
    down();
    type('Mine.');
    fireEvent.click(saveButton());
    await elapse();

    // Back, with a draft changed elsewhere.
    document = { ...document, draft: { content: 'Theirs.', draftVersion: 4, baseRevision: 2 } };
    back();
    await retry();
    expect(versions).toEqual([]);
    expect(screen.getByRole('alert').textContent).toContain('This text was also changed on another device.');
    expect(screen.getByText(/The text was changed on another device before this version was confirmed\./)).toBeTruthy();
    expect(textarea().value).toBe('Mine.');
    expect(document.draft?.content).toBe('Theirs.');
  });

  it('holds the version when the document was deleted, and says so', async () => {
    open();
    type('Once upon a tide. The keeper woke.');
    await elapse(1000);
    fail = (method) => (method === 'POST' ? documentNotFound() : undefined);
    fireEvent.click(saveButton());
    await elapse();
    expect(versions).toEqual([]);
    expect(screen.getByText(/The document was deleted with its history/)).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('This document was deleted elsewhere');
    expect(textarea().value).toBe('Once upon a tide. The keeper woke.');
  });

  it('refuses to delete while a version waits or is held, and says why', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    open();
    down();
    type('Once upon a tide. The keeper woke.');
    fireEvent.click(saveButton());
    await elapse();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('alert').textContent).toBe(
      'Not deleted: a version, a merge or a restore is in progress. Delete once it has finished.',
    );

    fail = (method) => (method === 'POST' ? reply(413, { statusCode: 413, message: 'Payload too large' }) : undefined);
    await retry();
    expect(screen.getByText('The server refused this version: it is not in the history.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('alert').textContent).toBe(
      'Not deleted: the versions listed below were not confirmed by the server. Copy what you need and discard them first.',
    );
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });
});
