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
/** While set, every write answers 503; reads go through. */
let writesUnreachable: boolean;
/** While set, a draft save is applied, then answered as an unreachable server would (503): its answer is lost. */
let loseDraftAnswers: boolean;
/** While set, a held version answer is the server's at the request, not at its release. */
let answerAtRequest: boolean;
/** While set, every version request fails as an unreachable server would (503); draft saves go through. */
let failVersions: boolean;
/** While set, every version request is refused for good (413, too large). */
let refuseVersions: boolean;
/** While set, the answers of version requests wait until `release` is called. */
let holdVersionAnswers: boolean;
let release: (() => void)[];
let queryClient: QueryClient;
let rerender: ((id: string) => void) | undefined;

/** The API's rules for reading a document, saving its draft and creating a version. */
const fakeApi = (method: string, path: string, body: unknown): Response => {
  if (unreachable || (writesUnreachable && method !== 'GET')) {
    return reply(503, { statusCode: 503, message: 'Unavailable' });
  }
  const [, , id, sub] = path.split('/');
  const document = id === undefined ? undefined : db.get(id);
  if (document?.draft === undefined)
    return reply(404, {
      statusCode: 404,
      error: 'Not Found',
      code: 'document_not_found',
      message: 'Document not found',
    });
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
    if (loseDraftAnswers) return reply(503, { statusCode: 503, message: 'Unavailable' });
    return reply(200, saved);
  }
  if (method === 'POST' && sub === 'revisions') {
    if (failVersions) return reply(503, { statusCode: 503, message: 'Unavailable' });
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
const refused = 'The server refused this version: it is not in the history.';
const deleted = 'The document was deleted with its history: this version is in no history now.';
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
  writesUnreachable = false;
  refuseVersions = false;
  failVersions = false;
  loseDraftAnswers = false;
  answerAtRequest = false;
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
    // A held answer is the server's at the moment it is released.
    if (holdVersionAnswers && method === 'POST' && path.endsWith('/revisions')) {
      const early = answerAtRequest ? fakeApi(method, path, body) : undefined;
      return new Promise<Response>((resolve) => release.push(() => resolve(early ?? fakeApi(method, path, body))));
    }
    return Promise.resolve(fakeApi(method, path, body));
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
    expect(status()).toBe('Draft saved · 1 version waiting for the server');

    type('Il était une fois un phare.');
    expect(status()).toBe('Unsaved changes · 1 version waiting for the server');

    holdVersionAnswers = true;
    await elapse(1000);
    // The write in flight is the run of the queue.
    expect(status()).toBe('Saving version…');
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
    // The text on screen is the draft the server confirmed, but a failed write says nothing sure of the draft.
    expect(status()).toBe('Retrying · 3 versions waiting for the server');
    type('Il était une fois un phare, la nuit.');
    await elapse(1000);
    expect(status()).toBe('Not saved · retrying · 3 versions waiting for the server');

    unreachable = false;
    await elapse(60_000);
    expect(status()).toBe('Draft saved · changed since revision 6');
  });

  it('does not call the draft saved when a write whose answer was lost may have put another text there', async () => {
    await open();
    // The save of B lands, its answer is lost; the writer goes back to A, the confirmed draft, and queues it.
    loseDraftAnswers = true;
    type('Il était une fois un phare.');
    await elapse(1000);
    expect(db.get('doc-1')?.draft?.content).toBe('Il était une fois un phare.');
    type('Il était une fois.');
    queue('Il était une fois.', 'Retour');
    const state = entryOf(queryClient, 'doc-1')?.autosave.getSnapshot();
    expect([state?.status, state?.content === state?.base.content]).toEqual(['retrying', true]);
    expect(status()).toBe('Retrying · 1 version waiting for the server');
  });

  it('says neither "not saved" nor "saved" when the draft save landed and the version request failed', async () => {
    await open();
    type('Il était une fois un phare.');
    failVersions = true;
    queue('Il était une fois un phare.', 'Un');
    await elapse(1000);
    // The run saved the text as the draft, then its version request failed: the machine retries for the version.
    // Not "Not saved": the draft is saved. Not "Draft saved" either: from its state alone, the machine cannot tell
    // this from a failed draft write whose answer was lost (below).
    expect(db.get('doc-1')?.draft?.content).toBe('Il était une fois un phare.');
    expect(entryOf(queryClient, 'doc-1')?.autosave.getSnapshot().status).toBe('retrying');
    expect(status()).toBe('Retrying · 1 version waiting for the server');

    // A text typed since is not on the server yet.
    type('Il était une fois un phare, la nuit.');
    expect(status()).toBe('Not saved · retrying · 1 version waiting for the server');

    failVersions = false;
    await elapse(60_000);
    expect(status()).toBe('Draft saved · changed since revision 3');
  });

  it('holds them when the text was changed on another device, and the status says the conflict alone', async () => {
    await open();
    unreachable = true;
    queue('Il était une fois.', 'Avant');
    await elapse(1000);
    expect(status()).toBe('Retrying · 1 version waiting for the server');
    const other = db.get('doc-1') as Document;
    db.set('doc-1', { ...other, draft: { content: 'Ailleurs.', draftVersion: 4, baseRevision: 2 } });
    unreachable = false;
    type('Il était une fois, ici.');
    await elapse(60_000);
    expect(status()).toBe('Not saved · changed elsewhere');
    expect(listed()).toEqual([
      [
        'Version “Avant”',
        'The text was changed on another device before this version was confirmed. It may already be in the history: look there before you discard it.',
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
      ['Version “Big”', refused, 'the first refused version'],
      ['Unnamed version', refused, 'the second refused version'],
    ]);
    expect(document.querySelector('.held-texts > p')?.textContent).toBe(
      'These versions were not confirmed by the server. They are kept only in this tab: a reload or a crash loses them. Copy what you need, then discard them.',
    );
  });

  it('copies one', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await holdTwo();
    const section = screen.getByRole('region', { name: 'Version “Big”' });
    fireEvent.click(within(section).getByRole('button', { name: 'Copy: Version “Big”' }));
    await elapse();
    expect(writeText).toHaveBeenCalledWith('the first refused version');
    expect(within(section).getByRole('button', { name: 'Copied: Version “Big”' })).toBeTruthy();
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('discards one only once the writer confirms, and only that one', async () => {
    await holdTwo();
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const discard = () => fireEvent.click(screen.getByRole('button', { name: 'Discard this version: Version “Big”' }));
    discard();
    expect(ask).toHaveBeenCalledWith('Discard this version? Its text is removed from this tab.');
    expect(listed()).toHaveLength(2);

    ask.mockReturnValue(true);
    discard();
    await elapse();
    expect(listed()).toEqual([['Unnamed version', refused, 'the second refused version']]);
    expect(document.querySelector('.held-texts > p')?.textContent).toBe(
      'This version was not confirmed by the server. It is kept only in this tab: a reload or a crash loses it. Copy what you need, then discard it.',
    );
  });

  it('lists them again after the editor was left and the document reopened', async () => {
    await holdTwo();
    await open('doc-2');
    await elapse(1000);
    expect(listed()).toEqual([]);
    queryClient.removeQueries({ queryKey: queryKeys.document('doc-1') });
    await open('doc-1');
    expect(listed().map(([label]) => label)).toEqual(['Version “Big”', 'Unnamed version']);
  });

  it('tells two unnamed versions apart, in their regions and their buttons', async () => {
    await open();
    refuseVersions = true;
    queue('the first unnamed version');
    queue('the second unnamed version');
    await elapse(1000);
    expect(listed().map(([label]) => label)).toEqual(['Unnamed version, 1 of 2', 'Unnamed version, 2 of 2']);
    const second = screen.getByRole('region', { name: 'Unnamed version, 2 of 2' });
    expect(
      within(second)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual(['Copy: Unnamed version, 2 of 2', 'Discard this version: Unnamed version, 2 of 2']);
  });

  it('moves the focus to a control that remains after a discard', async () => {
    await holdTwo();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const discard = (label: string) => {
      const button = screen.getByRole('button', { name: `Discard this version: ${label}` });
      button.focus();
      fireEvent.click(button);
    };
    discard('Version “Big”');
    await elapse();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy: Unnamed version' }));
    discard('Unnamed version');
    await elapse();
    expect(document.activeElement).toBe(screen.getByPlaceholderText('Start writing…'));
  });

  it('says when a copy fails after an earlier one worked, and selects the text instead', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await holdTwo();
    fireEvent.click(screen.getByRole('button', { name: 'Copy: Version “Big”' }));
    await elapse();
    expect(screen.getByRole('button', { name: 'Copied: Version “Big”' })).toBeTruthy();

    writeText.mockReturnValue(Promise.reject(new Error('Refused')));
    fireEvent.click(screen.getByRole('button', { name: 'Copied: Version “Big”' }));
    await elapse();
    expect(screen.getByRole('button', { name: 'Copy: Version “Big”' }).textContent).toBe('Copy');
    const field = within(screen.getByRole('region', { name: 'Version “Big”' })).getByRole('textbox');
    expect(field instanceof HTMLTextAreaElement && [field.selectionStart, field.selectionEnd]).toEqual([
      0,
      'the first refused version'.length,
    ]);
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', fetchMock);
  });
});

describe('the versions waiting, in the editor', () => {
  it('shows their text on demand, once the writer typed on, with nothing to discard', async () => {
    await open();
    unreachable = true;
    queue('Il était une fois.', 'Avant');
    type('Il était une fois, plus tard.');
    await elapse(1000);
    const summary = screen.getByText('Show the version waiting for the server');
    expect(summary.closest('details')?.textContent).toContain(
      'It is kept only in this tab until the server takes it: a reload or a crash loses it.',
    );
    expect(listed()).toEqual([['Version “Avant”', undefined, 'Il était une fois.']]);
    expect(screen.queryByRole('button', { name: /^Discard/ })).toBeNull();

    unreachable = false;
    await elapse(60_000);
    expect(document.querySelector('.held-texts')).toBeNull();
  });

  it('numbers a held and a waiting version that read the same', async () => {
    await open();
    refuseVersions = true;
    queue('a refused version');
    await elapse(1000);
    refuseVersions = false;
    unreachable = true;
    queue('a waiting version');
    await elapse(1000);
    expect(listed().map(([label]) => label)).toEqual(['Unnamed version, 1 of 2', 'Unnamed version, 2 of 2']);
  });

  it('keeps them reachable when the document is reopened while the server cannot be read', async () => {
    await holdTwo();
    unreachable = true;
    queue('a waiting version', 'Attente');
    await open('doc-2');
    queryClient.removeQueries({ queryKey: queryKeys.document('doc-1') });
    await open('doc-1');
    // The read is tried again a few times first.
    await elapse(30_000);
    expect(screen.getByText('This document will open as soon as the server is back.')).toBeTruthy();
    expect(listed().map(([label, , text]) => [label, text])).toEqual([
      ['Version “Big”', 'the first refused version'],
      ['Unnamed version', 'the second refused version'],
      ['Version “Attente”', 'a waiting version'],
    ]);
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
      ['Version “Big”', refused, 'a refused version'],
    ]);
    const section = screen.getByRole('region', { name: 'Version “Big”' });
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
    expect(listed()).toEqual([['Version “Big”', refused, 'Il était une fois.']]);
  });

  it('discards what it shows, held versions included, and the page goes', async () => {
    await deletedWithOneHeld();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Discard these copies' }));
    await elapse();
    expect(screen.getByText('Oh, no tale told here.')).toBeTruthy();
    expect(entryOf(queryClient, 'doc-1')).toBeUndefined();
  });

  it('lists a version still waiting, to copy, and discards it with the rest', async () => {
    await open();
    // Its runs fail: it waits, between two tries, when a read finds the document gone.
    writesUnreachable = true;
    type('the text after it');
    queue('the text after it', 'Avant');
    await elapse(1000);
    expect(entryOf(queryClient, 'doc-1')?.versions.getSnapshot().waiting).toHaveLength(1);
    db.delete('doc-1');
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.document('doc-1') });
    });
    await elapse();
    expect(listed()).toEqual([
      ['Your text', undefined, 'the text after it'],
      ['Version “Avant”', deleted, 'the text after it'],
    ]);
    expect(
      screen.getByRole('heading', { name: 'This document was deleted elsewhere' }).nextElementSibling?.textContent,
    ).toContain('The version below is kept only in this tab: a reload or a crash loses it.');
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy: Version “Avant”' }));
    await elapse();
    expect(writeText).toHaveBeenCalledWith('the text after it');
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', fetchMock);

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Discard these copies' }));
    await elapse();
    expect(screen.getByText('Oh, no tale told here.')).toBeTruthy();
    expect(entryOf(queryClient, 'doc-1')).toBeUndefined();
  });

  it('discards nothing while a version it lists is being sent, then shows it held', async () => {
    await open();
    type('the text after it');
    holdVersionAnswers = true;
    queue('the text after it', 'Avant');
    await elapse(1000);
    expect(release).toHaveLength(1);
    db.delete('doc-1');
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.document('doc-1') });
    });
    await elapse();
    expect(listed().map(([label]) => label)).toEqual(['Your text', 'Version “Avant”']);

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Discard these copies' }));
    await elapse();
    expect(screen.getByRole('alert').textContent).toBe(
      'Nothing was discarded: a version is being sent to the server at this moment. Try again shortly.',
    );
    expect(entryOf(queryClient, 'doc-1')?.versions.getSnapshot().waiting).toHaveLength(1);

    // Its request finds the document gone: the version is held, and still listed.
    holdVersionAnswers = false;
    for (const answer of release.splice(0)) answer();
    await elapse();
    expect(entryOf(queryClient, 'doc-1')?.versions.getSnapshot().held).toHaveLength(1);
    expect(listed().map(([label]) => label)).toEqual(['Your text', 'Version “Avant”']);
    fireEvent.click(screen.getByRole('button', { name: 'Discard these copies' }));
    await elapse();
    expect(screen.getByText('Oh, no tale told here.')).toBeTruthy();
  });

  it('keeps a version whose creation is answered after a read found the document gone', async () => {
    await open();
    holdVersionAnswers = true;
    answerAtRequest = true;
    queue('Il était une fois.', 'Créée');
    type('the text after it');
    await elapse(1000);
    // The server created the version; its answer is late. The document is deleted, and a read finds it gone.
    expect(release).toHaveLength(1);
    expect(db.get('doc-1')?.revision).toBe(3);
    db.delete('doc-1');
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.document('doc-1') });
    });
    await elapse();
    expect(listed().map(([label]) => label)).toEqual(['Your text', 'Version “Créée”']);

    // The late answer says created: the version went with the document, so its text stays here.
    holdVersionAnswers = false;
    for (const answer of release.splice(0)) answer();
    await elapse(1000);
    expect(entryOf(queryClient, 'doc-1')?.versions.getSnapshot().held).toMatchObject([
      { text: 'Il était une fois.', reason: 'deleted' },
    ]);
    expect(listed()).toEqual([
      ['Your text', undefined, 'the text after it'],
      ['Version “Créée”', deleted, 'Il était une fois.'],
    ]);
  });

  it('discards nothing when a version was queued after the page was shown, and shows it', async () => {
    await deletedWithOneHeld();
    // Queued while the confirmation is open: the page did not show it.
    vi.spyOn(window, 'confirm').mockImplementation(() => {
      void queueVersion(queryClient, 'doc-1', 'a version queued late', 'Late');
      return true;
    });
    fireEvent.click(screen.getByRole('button', { name: 'Discard these copies' }));
    await elapse();
    expect(screen.getByRole('alert').textContent).toBe(
      'Nothing was discarded: this tab holds a copy that was not shown yet. It is listed above.',
    );
    expect(listed()).toEqual([
      ['Your text', undefined, 'the text after it'],
      ['Version “Big”', refused, 'a refused version'],
      ['Version “Late”', deleted, 'a version queued late'],
    ]);
  });

  it('discards nothing when a version was held after the page was shown, and shows it', async () => {
    await deletedWithOneHeld();
    // Queued, then held (as its run would, the document being gone), before the click: the page did not show it.
    const ask = vi.spyOn(window, 'confirm').mockImplementation(() => {
      entryOf(queryClient, 'doc-1')?.versions.enqueue('a version held late', 'Late');
      entryOf(queryClient, 'doc-1')?.versions.holdAll('deleted');
      return true;
    });
    fireEvent.click(screen.getByRole('button', { name: 'Discard these copies' }));
    expect(entryOf(queryClient, 'doc-1')?.versions.getSnapshot().held).toHaveLength(2);
    await elapse();
    expect(screen.getByRole('alert').textContent).toContain('Nothing was discarded');
    expect(listed().map(([label]) => label)).toEqual(['Your text', 'Version “Big”', 'Version “Late”']);

    // Seen now: the next discard takes everything.
    ask.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Discard these copies' }));
    await elapse();
    expect(screen.getByText('Oh, no tale told here.')).toBeTruthy();
    expect(entryOf(queryClient, 'doc-1')).toBeUndefined();
  });
});
