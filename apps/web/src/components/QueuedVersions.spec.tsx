import type { CreateRevisionInput, Document, SaveDraftInput } from '@reviewr/shared';
import type { QueryClient } from '@tanstack/react-query';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys, reachability } from '../api';
import { entryOf, queueVersion, useAutosaveGuard } from '../autosave/useAutosave';
import { createQueryClient } from '../queryClient';
import { DocumentView } from './DocumentView';

const fetchMock = vi.mocked(fetch);

const reply = (status: number, body?: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: () => (body === undefined ? Promise.reject(new Error('No body')) : Promise.resolve(structuredClone(body))),
  }) as unknown as Response;

const fresh = (id: string, content: string): Document => ({
  id,
  title: null,
  revision: 2,
  content,
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-02T10:00:00.000Z',
  draft: { content, draftVersion: 3, baseRevision: 2 },
});

let db: Map<string, Document>;
/** While set, every request answers 503. */
let unreachable: boolean;
/** While set, every version request is refused for good (413, too large). */
let refuseVersions: boolean;
/** While set, the answers of version requests wait until `release` is called. */
let holdVersionAnswers: boolean;
let release: (() => void)[];
let queryClient: QueryClient;
let rerender: ((id: string) => void) | undefined;

/** The API's rules for reading a document, saving its draft and creating a version. */
const fakeApi = (method: string, path: string, body: unknown): Response => {
  if (unreachable) return reply(503, { statusCode: 503, message: 'Unavailable' });
  const [, , id, sub] = path.split('/');
  const document = id === undefined ? undefined : db.get(id);
  if (document?.draft === undefined) return reply(404, { statusCode: 404, message: 'Not found' });
  const { draft } = document;
  if (method === 'GET' && sub === undefined) return reply(200, document);
  if (method === 'PUT' && sub === 'draft') {
    const input = body as SaveDraftInput;
    if (draft.content === input.content) return reply(200, draft);
    if (draft.draftVersion !== input.draftVersion) {
      return reply(409, { statusCode: 409, message: 'Conflict', code: 'draft_conflict', draft });
    }
    const saved = { ...draft, content: input.content, draftVersion: draft.draftVersion + 1 };
    db.set(document.id, { ...document, draft: saved });
    return reply(200, saved);
  }
  if (method === 'POST' && sub === 'revisions') {
    if (refuseVersions) return reply(413, { statusCode: 413, message: 'Too large' });
    const input = body as CreateRevisionInput;
    if (draft.draftVersion !== input.draftVersion) {
      return reply(409, { statusCode: 409, message: 'Conflict', code: 'draft_conflict', draft });
    }
    const revision = document.revision + 1;
    const next = { ...document, revision, content: draft.content, draft: { ...draft, baseRevision: revision } };
    db.set(document.id, next);
    return reply(200, { ...next, savedRevision: revision });
  }
  return reply(404, { statusCode: 404, message: 'Not found' });
};

const Harness = ({ id }: { id: string }) => {
  useAutosaveGuard();
  return <DocumentView key={id} id={id} onDeleted={() => {}} onGoBack={() => {}} onOpen={() => {}} />;
};

const show = (id: string) => {
  const app = (next: string) => (
    <QueryClientProvider client={queryClient}>
      <Harness id={next} />
    </QueryClientProvider>
  );
  if (rerender === undefined) {
    const view = render(app(id));
    rerender = (next) => view.rerender(app(next));
  } else {
    rerender(id);
  }
};

/** Lets `ms` go by, and every response and render that follows. */
const elapse = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

const open = async (id = 'doc-1') => {
  show(id);
  await elapse();
};

const status = () => screen.getByRole('status').textContent;
const type = (value: string) => fireEvent.change(screen.getByPlaceholderText('Start writing…'), { target: { value } });
const queue = (text: string, name?: string) => act(() => void queueVersion(queryClient, 'doc-1', text, name));

/** The held texts listed: label, note and text. */
const listed = () =>
  [...document.querySelectorAll<HTMLElement>('.held-text')].map((section) => [
    section.querySelector('h3')?.textContent,
    section.querySelector('.held-text-note')?.textContent,
    section.querySelector('textarea')?.value,
  ]);

/** Two versions refused for good, then a later text saved: the editor shows `saved` and the two versions held. */
const holdTwo = async () => {
  await open();
  refuseVersions = true;
  queue('the first refused version', 'Big');
  queue('the second refused version');
  type('the text after them');
  await elapse(1000);
  refuseVersions = false;
  expect(db.get('doc-1')?.draft?.content).toBe('the text after them');
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  window.localStorage.clear();
  db = new Map([fresh('doc-1', 'Il était une fois.'), fresh('doc-2', 'Chère mer,')].map((d) => [d.id, d]));
  unreachable = false;
  refuseVersions = false;
  holdVersionAnswers = false;
  release = [];
  queryClient = createQueryClient();
  queryClient.setDefaultOptions({ queries: { refetchOnWindowFocus: false, retry: false, staleTime: Infinity } });
  for (const document of db.values()) queryClient.setQueryData(queryKeys.document(document.id), document);
  rerender = undefined;
  fetchMock.mockImplementation((input, init) => {
    const method = init?.method ?? 'GET';
    const path = new URL(input instanceof Request ? input.url : input.toString(), 'http://localhost').pathname.replace(
      /^\/api/,
      '',
    );
    if (method === 'GET' && path.includes('/revisions')) return Promise.resolve(reply(200, []));
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const response = fakeApi(method, path, body);
    if (holdVersionAnswers && method === 'POST' && path.endsWith('/revisions')) {
      return new Promise<Response>((resolve) => release.push(() => resolve(response)));
    }
    return Promise.resolve(response);
  });
});

afterEach(async () => {
  for (const answer of release) answer();
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
  reachability.reportSuccess();
  fetchMock.mockReset();
});

describe('the versions waiting for the server, in the status', () => {
  it('says nothing more while none waits', async () => {
    await open();
    expect(status()).toBe('Saved · revision 2');
    expect(document.querySelector('.held-texts')).toBeNull();
  });

  it('counts one version, then several, with each state of the text, and goes once they are saved', async () => {
    await open();
    // Queued on the saved text: the text is not called unsaved for it.
    queue('Il était une fois.', 'Un');
    expect(status()).toBe('1 version waiting for the server');

    type('Il était une fois un phare.');
    expect(status()).toBe('Unsaved changes · 1 version waiting for the server');

    holdVersionAnswers = true;
    await elapse(1000);
    expect(status()).toBe('Saving… · 1 version waiting for the server');
    holdVersionAnswers = false;
    for (const answer of release.splice(0)) answer();
    await elapse(1000);
    // The version holds the text it was queued with, not the one typed after.
    expect(status()).toBe('Draft saved · changed since revision 3');

    unreachable = true;
    // Three different texts: the same text queued twice in a row is one version.
    queue('Il était une fois un phare.', 'Deux');
    queue('Il était une fois un phare, et la mer.', 'Trois');
    queue('Il était une fois un phare.', 'Quatre');
    await elapse(1000);
    expect(status()).toBe('Not saved · retrying · 3 versions waiting for the server');

    unreachable = false;
    await elapse(60_000);
    expect(status()).toBe('Saved · revision 6');
  });

  it('holds them when the text was changed on another device, and the status says the conflict alone', async () => {
    await open();
    unreachable = true;
    queue('Il était une fois.', 'Avant');
    await elapse(1000);
    expect(status()).toBe('Not saved · retrying · 1 version waiting for the server');
    const other = db.get('doc-1') as Document;
    db.set('doc-1', { ...other, draft: { content: 'Ailleurs.', draftVersion: 4, baseRevision: 2 } });
    unreachable = false;
    type('Il était une fois, ici.');
    await elapse(60_000);
    expect(status()).toBe('Not saved · changed elsewhere');
    expect(listed()).toEqual([
      [
        'Version “Avant”, not saved',
        'The text was changed on another device before this version could be saved.',
        'Il était une fois.',
      ],
    ]);
  });
});

describe('the versions held, in the editor', () => {
  it('lists each with its name and why it is held', async () => {
    await holdTwo();
    expect(status()).toBe('Draft saved · changed since revision 2');
    expect(listed()).toEqual([
      ['Version “Big”, not saved', 'The server refused this version.', 'the first refused version'],
      ['A version not saved', 'The server refused this version.', 'the second refused version'],
    ]);
    expect(document.querySelector('.held-texts > p')?.textContent).toBe(
      'These versions could not be saved and are kept only on this device. Copy what you need, then discard them.',
    );
  });

  it('copies one', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await holdTwo();
    const section = screen.getByRole('region', { name: 'Version “Big”, not saved' });
    fireEvent.click(within(section).getByRole('button', { name: 'Copy' }));
    await elapse();
    expect(writeText).toHaveBeenCalledWith('the first refused version');
    expect(within(section).getByRole('button', { name: 'Copied' })).toBeTruthy();
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('discards one only once the writer confirms, and only that one', async () => {
    await holdTwo();
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const section = screen.getByRole('region', { name: 'Version “Big”, not saved' });
    fireEvent.click(within(section).getByRole('button', { name: 'Discard this version' }));
    expect(ask).toHaveBeenCalledWith('Discard this version? Its text is removed from this device.');
    expect(listed()).toHaveLength(2);

    ask.mockReturnValue(true);
    fireEvent.click(within(section).getByRole('button', { name: 'Discard this version' }));
    await elapse();
    expect(listed()).toEqual([
      ['A version not saved', 'The server refused this version.', 'the second refused version'],
    ]);
    expect(document.querySelector('.held-texts > p')?.textContent).toBe(
      'This version could not be saved and is kept only on this device. Copy what you need, then discard it.',
    );
  });

  it('lists them again after the editor was left and the document reopened', async () => {
    await holdTwo();
    await open('doc-2');
    await elapse(1000);
    expect(listed()).toEqual([]);
    queryClient.removeQueries({ queryKey: queryKeys.document('doc-1') });
    await open('doc-1');
    expect(listed().map(([label]) => label)).toEqual(['Version “Big”, not saved', 'A version not saved']);
  });
});

describe('the versions held, on the recovery page of a deleted document', () => {
  /** A version held, then the document deleted elsewhere and read again: the recovery page shows. */
  const deletedWithOneHeld = async () => {
    await open();
    refuseVersions = true;
    queue('a refused version', 'Big');
    type('the text after it');
    await elapse(1000);
    refuseVersions = false;
    db.delete('doc-1');
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.document('doc-1') });
    });
    await elapse();
    expect(screen.getByRole('heading', { name: 'This document was deleted elsewhere' })).toBeTruthy();
  };

  it('lists them with the other texts, each to copy or save as a new document', async () => {
    await deletedWithOneHeld();
    expect(listed()).toEqual([
      ['Your text', undefined, 'the text after it'],
      ['Version “Big”, not saved', 'The server refused this version.', 'a refused version'],
    ]);
    const section = screen.getByRole('region', { name: 'Version “Big”, not saved' });
    expect(
      within(section)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Copy', 'Save as a new document']);
  });

  it('lists a held version alone when the tab holds no other text', async () => {
    await open();
    refuseVersions = true;
    queue('Il était une fois.', 'Big');
    await elapse(1000);
    refuseVersions = false;
    // The text was never edited, and it is saved: only the version remains to recover.
    expect(status()).toBe('Saved · revision 2');
    db.delete('doc-1');
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.document('doc-1') });
    });
    await elapse();
    expect(listed()).toEqual([['Version “Big”, not saved', 'The server refused this version.', 'Il était une fois.']]);
  });

  it('discards what it shows, held versions included, and the page goes', async () => {
    await deletedWithOneHeld();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Discard these copies' }));
    await elapse();
    expect(screen.getByText('Oh, no tale told here.')).toBeTruthy();
    expect(entryOf(queryClient, 'doc-1')).toBeUndefined();
  });

  it('keeps a version held after the page was shown, and shows it', async () => {
    await deletedWithOneHeld();
    // Held while the confirmation is open: the page did not show it.
    vi.spyOn(window, 'confirm').mockImplementation(() => {
      void queueVersion(queryClient, 'doc-1', 'a version held late', 'Late');
      return true;
    });
    fireEvent.click(screen.getByRole('button', { name: 'Discard these copies' }));
    // Its run finds the document gone and holds it.
    await elapse(1000);
    expect(entryOf(queryClient, 'doc-1')).toBeDefined();
    expect(listed().map(([label, , text]) => [label, text])).toEqual([
      ['Your text', 'the text after it'],
      ['Version “Late”, not saved', 'a version held late'],
    ]);
    expect(screen.getByRole('region', { name: 'Version “Late”, not saved' }).textContent).toContain(
      'The document was deleted before this version could be saved.',
    );
  });
});
