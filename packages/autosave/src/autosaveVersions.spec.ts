import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAutosave, type Autosave, type AutosaveState, type Draft, type SaveResult } from './autosave.js';
import { createVersionQueue, type VersionQueue, type VersionRequest, type VersionResult } from './versionQueue.js';

type Mode = 'up' | 'down' | 'lost';

/**
 * A fake API with the rules of `PUT /documents/:id/draft` and `POST /documents/:id/revisions` (idempotency key
 * included). Each request takes the next mode of `next`, or `down` while `down` is set, `up` otherwise: `down` fails
 * without reaching the server, `lost` is applied and its answer lost. `arrives` runs as a request reaches the server,
 * before it is applied: the writer types, clicks or another device writes then.
 */
const fakeApi = () => {
  const server = {
    draft: { content: 'Once', draftVersion: 1 } as Draft,
    revisions: [{ text: 'Once', name: undefined as string | undefined }],
    keys: new Map<string, { body: string; revision: number }>(),
    deleted: false,
    tooLarge: new Set<string>(),
    next: [] as Mode[],
    down: false,
    arrives: (_input: Draft | VersionRequest): void => undefined,
    sent: [] as (Draft | VersionRequest)[],
    overlapped: false,
  };
  const head = () => server.revisions.length;
  let inFlight = false;

  const request = async <T>(input: Draft | VersionRequest, apply: () => T): Promise<T> => {
    server.overlapped ||= inFlight;
    inFlight = true;
    server.sent.push(input);
    await Promise.resolve();
    inFlight = false;
    server.arrives(input);
    const mode = server.next.shift() ?? (server.down ? 'down' : 'up');
    if (mode === 'down') {
      throw new Error('unreachable');
    }
    const answer = apply();
    if (mode === 'lost') {
      throw new Error('answer lost');
    }

    return answer;
  };

  const saveDraft = async (draft: Draft): Promise<SaveResult> =>
    request(draft, (): SaveResult => {
      if (server.deleted) {
        return { kind: 'rejected', error: 'gone', permanent: true };
      }
      if (server.tooLarge.has(draft.content)) {
        return { kind: 'rejected', error: 'too large', permanent: false };
      }
      const current = server.draft;
      if (current.content === draft.content && current.draftVersion !== draft.draftVersion) {
        return { kind: 'saved', draftVersion: current.draftVersion };
      }
      if (current.draftVersion !== draft.draftVersion) {
        return { kind: 'conflict', server: { ...current } };
      }
      server.draft = { content: draft.content, draftVersion: current.draftVersion + 1 };

      return { kind: 'saved', draftVersion: server.draft.draftVersion };
    });

  const createVersion = async (input: VersionRequest): Promise<VersionResult> =>
    request(input, (): VersionResult => {
      if (server.deleted) {
        return { kind: 'rejected', error: 'gone', permanent: true };
      }
      const body = JSON.stringify([input.draftVersion, input.baseRevision, input.name ?? '']);
      const recorded = server.keys.get(input.idempotencyKey);
      if (recorded !== undefined) {
        return { kind: 'created', revision: recorded.revision, head: head() };
      }
      if (server.draft.draftVersion !== input.draftVersion) {
        return { kind: 'conflict', server: { ...server.draft } };
      }
      if (server.draft.content !== server.revisions[head() - 1]?.text) {
        if (head() !== input.baseRevision) {
          return { kind: 'stale', head: head() };
        }
        server.revisions.push({ text: server.draft.content, name: input.name });
      }
      server.keys.set(input.idempotencyKey, { body, revision: head() });

      return { kind: 'created', revision: head(), head: head() };
    });

  /** Another device saves `content` as the draft. */
  const elsewhere = (content: string) => {
    server.draft = { content, draftVersion: server.draft.draftVersion + 1 };
  };

  return { server, saveDraft, createVersion, elsewhere };
};

const isVersionRequest = (input: Draft | VersionRequest): input is VersionRequest => 'idempotencyKey' in input;

describe('createAutosave with a version queue', () => {
  let api: ReturnType<typeof fakeApi>;
  let queue: VersionQueue;
  let autosave: Autosave;
  /** Every state the machine went through. */
  let states: AutosaveState[];

  const texts = () => api.server.revisions.map((revision) => revision.text);

  beforeEach(() => {
    vi.useFakeTimers();
    api = fakeApi();
    let keys = 0;
    queue = createVersionQueue({
      saveDraft: api.saveDraft,
      createVersion: api.createVersion,
      newKey: () => `key-${++keys}`,
    });
    autosave = createAutosave({
      base: { content: 'Once', draftVersion: 1 },
      save: api.saveDraft,
      debounceMs: 500,
      versions: { queue, head: 1 },
    });
    states = [autosave.getSnapshot()];
    autosave.subscribe(() => states.push(autosave.getSnapshot()));
  });

  afterEach(() => {
    autosave.dispose();
    expect(api.server.overlapped).toBe(false);
    // Never saved while a version waits.
    expect(states.filter((state) => state.status === 'saved' && (state.versions?.waiting ?? 0) > 0)).toEqual([]);
    vi.useRealTimers();
  });

  it('creates the versions queued while the server is down in order on the retry, then saves the latest text', async () => {
    api.server.down = true;
    autosave.edit('One');
    queue.enqueue('One', 'first');
    autosave.edit('Two');
    queue.enqueue('Two', 'second');
    autosave.edit('Three');
    expect(await autosave.flush()).toBe('failed');
    expect(autosave.getSnapshot()).toMatchObject({ status: 'retrying', versions: { waiting: 2, head: 1 } });

    api.server.down = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.server.revisions).toEqual([
      { text: 'Once', name: undefined },
      { text: 'One', name: 'first' },
      { text: 'Two', name: 'second' },
    ]);
    expect(api.server.draft).toEqual({ content: 'Three', draftVersion: 4 });
    expect(autosave.getSnapshot()).toEqual({
      status: 'saved',
      content: 'Three',
      base: { content: 'Three', draftVersion: 4 },
      versions: { waiting: 0, head: 3 },
    });
  });

  it('runs a version queued with no text change since the last save', async () => {
    autosave.edit('One');
    expect(await autosave.flush()).toBe('saved');
    queue.enqueue('One', 'named');
    expect(autosave.getSnapshot()).toMatchObject({ status: 'unsaved', versions: { waiting: 1, head: 1 } });

    await vi.advanceTimersByTimeAsync(500);
    expect(api.server.revisions.at(-1)).toEqual({ text: 'One', name: 'named' });
    expect(autosave.getSnapshot()).toMatchObject({ status: 'saved', content: 'One', versions: { waiting: 0, head: 2 } });
  });

  it('settles a flush only once the versions queued during its save are created', async () => {
    const settled: string[] = [];
    let outcome: string | undefined;
    api.server.arrives = (input) => {
      if (!isVersionRequest(input) && input.content === 'One' && queue.getSnapshot().waiting.length === 0) {
        queue.enqueue('One', 'during');
      }
      if (isVersionRequest(input)) {
        settled.push(`version sent, flush ${outcome ?? 'pending'}`);
      }
    };
    autosave.edit('One');
    const flushed = autosave.flush().then((settledAs) => {
      outcome = settledAs;
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushed;

    expect(settled).toEqual(['version sent, flush pending']);
    expect(outcome).toBe('saved');
    expect(texts()).toEqual(['Once', 'One']);
  });

  it('goes on from the draft and head a failed run confirmed, and the retry creates the rest once', async () => {
    autosave.edit('One');
    queue.enqueue('One');
    autosave.edit('Two');
    queue.enqueue('Two');
    autosave.edit('Three');
    // The second version is created, but its answer is lost.
    api.server.next = ['up', 'up', 'up', 'lost'];
    expect(await autosave.flush()).toBe('failed');
    expect(autosave.getSnapshot()).toMatchObject({
      status: 'retrying',
      base: { content: 'Two', draftVersion: 3 },
      versions: { waiting: 1, head: 2 },
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(texts()).toEqual(['Once', 'One', 'Two']);
    expect(autosave.getSnapshot()).toMatchObject({
      status: 'saved',
      base: { content: 'Three', draftVersion: 4 },
      versions: { waiting: 0, head: 3 },
    });
  });

  it("takes a queued text whose draft save was lost, brought back by a read, for this device's own", async () => {
    autosave.edit('One');
    queue.enqueue('One');
    autosave.edit('Two');
    api.server.next = ['lost'];
    expect(await autosave.flush()).toBe('failed');
    expect(api.server.draft).toEqual({ content: 'One', draftVersion: 2 });

    autosave.refresh({ content: 'One', draftVersion: 2 });
    expect(autosave.getSnapshot()).toMatchObject({ status: 'unsaved', base: { content: 'One', draftVersion: 2 } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(texts()).toEqual(['Once', 'One']);
    expect(autosave.getSnapshot()).toMatchObject({ status: 'saved', base: { content: 'Two' } });
  });

  it("stops on another device's draft met by the run, with the versions held and the latest text kept", async () => {
    autosave.edit('One');
    queue.enqueue('One');
    queue.enqueue('One more');
    autosave.edit('Mine');
    api.elsewhere('Theirs');
    expect(await autosave.flush()).toBe('conflict');

    expect(autosave.getSnapshot()).toMatchObject({
      status: 'conflict',
      content: 'Mine',
      server: { content: 'Theirs', draftVersion: 2 },
      versions: { waiting: 0 },
    });
    expect(queue.getSnapshot().held.map(({ text, reason }) => [text, reason])).toEqual([
      ['One', 'conflict'],
      ['One more', 'conflict'],
    ]);
    expect(api.server.draft.content).toBe('Theirs');
    expect(texts()).toEqual(['Once']);
  });

  it('holds the waiting versions when its own save meets a conflict, before the writer resolves it', async () => {
    api.server.arrives = (input) => {
      if (!isVersionRequest(input) && input.content === 'One') {
        api.elsewhere('Theirs');
        queue.enqueue('One');
      }
    };
    autosave.edit('One');
    expect(await autosave.flush()).toBe('conflict');
    expect(queue.getSnapshot()).toMatchObject({ waiting: [], held: [{ text: 'One', reason: 'conflict' }] });

    autosave.resolve('Merged', { content: 'Theirs', draftVersion: 2 });
    expect(await autosave.flush()).toBe('saved');
    expect(api.server.draft.content).toBe('Merged');
    expect(texts()).toEqual(['Once']);
  });

  it('holds the waiting versions when a read brings another draft', async () => {
    api.server.down = true;
    autosave.edit('One');
    queue.enqueue('One');
    expect(await autosave.flush()).toBe('failed');

    autosave.refresh({ content: 'Theirs', draftVersion: 2 });
    expect(autosave.getSnapshot()).toMatchObject({ status: 'conflict', versions: { waiting: 0 } });
    expect(queue.getSnapshot().held).toMatchObject([{ text: 'One', reason: 'conflict' }]);
    // A version saved while in conflict is held at once.
    queue.enqueue('Two');
    expect(queue.getSnapshot().held).toHaveLength(2);
  });

  it('is rejected for good when the run or its own save finds the document deleted', async () => {
    api.server.deleted = true;
    autosave.edit('One');
    queue.enqueue('One');
    expect(await autosave.flush()).toBe('rejected');
    expect(autosave.getSnapshot()).toMatchObject({ status: 'rejected', permanent: true, content: 'One' });
    expect(queue.getSnapshot().held).toMatchObject([{ text: 'One', reason: 'deleted' }]);

    // A version saved after that is held, never sent.
    const sent = api.server.sent.length;
    queue.enqueue('Two');
    await vi.advanceTimersByTimeAsync(5000);
    expect(queue.getSnapshot().held).toHaveLength(2);
    expect(api.server.sent).toHaveLength(sent);
  });

  it('holds a version queued during its own save that finds the document deleted', async () => {
    api.server.arrives = (input) => {
      if (!isVersionRequest(input)) {
        api.server.deleted = true;
        queue.enqueue('One');
      }
    };
    autosave.edit('One');
    expect(await autosave.flush()).toBe('rejected');
    expect(queue.getSnapshot()).toMatchObject({ waiting: [], held: [{ text: 'One', reason: 'deleted' }] });
  });

  it('saves the text typed during a run right after it, on what the run confirmed', async () => {
    api.server.arrives = (input) => {
      if (isVersionRequest(input)) {
        autosave.edit('Typed during the run');
      }
    };
    autosave.edit('One');
    queue.enqueue('One');
    expect(await autosave.flush()).toBe('saved');
    expect(texts()).toEqual(['Once', 'One']);
    // Only the version's draft save, then the typed text on its counter: no draft save during the run.
    expect(api.server.sent.filter((input) => !isVersionRequest(input))).toEqual([
      { content: 'One', draftVersion: 1 },
      { content: 'Typed during the run', draftVersion: 2 },
    ]);
    expect(autosave.getSnapshot()).toMatchObject({ status: 'saved', content: 'Typed during the run' });
  });

  it('runs the waiting versions while the local text is refused', async () => {
    api.server.tooLarge.add('Huge');
    autosave.edit('Huge');
    expect(await autosave.flush()).toBe('rejected');
    queue.enqueue('One');
    await vi.advanceTimersByTimeAsync(500);

    expect(texts()).toEqual(['Once', 'One']);
    expect(autosave.getSnapshot()).toMatchObject({ status: 'rejected', content: 'Huge', versions: { waiting: 0 } });
  });
});
