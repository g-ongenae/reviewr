import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAutosave, type Autosave, type AutosaveState, type Draft, type SaveResult } from './autosave.js';
import { createVersionQueue, type VersionQueue, type VersionRequest, type VersionResult } from './versionQueue.js';

type Mode = 'up' | 'down' | 'lost';

/** More requests than any case sends. */
const maxRequests = 100;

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
    /** Called once a request is applied, before its answer is delivered. */
    answered: (_input: Draft | VersionRequest, _answer: unknown): void => undefined,
    /** Set when more requests were sent than any case needs: a loop fails an assertion instead of never ending. */
    overflowed: false,
    sent: [] as (Draft | VersionRequest)[],
    overlapped: false,
  };
  const head = () => server.revisions.length;
  let inFlight = false;

  const request = async <T>(input: Draft | VersionRequest, apply: () => T): Promise<T> => {
    server.overlapped ||= inFlight;
    if (server.sent.length >= maxRequests) {
      server.overflowed = true;
      throw new Error('too many requests');
    }
    inFlight = true;
    server.sent.push(input);
    await Promise.resolve();
    // Still in flight while another device or the writer acts: a request they start then overlaps this one.
    server.arrives(input);
    const mode = server.next.shift() ?? (server.down ? 'down' : 'up');
    if (mode === 'down') {
      inFlight = false;
      throw new Error('unreachable');
    }
    const answer = apply();
    server.answered(input, answer);
    inFlight = false;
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
        if (recorded.body !== body) {
          return { kind: 'rejected', error: '422', permanent: false };
        }

        return { kind: 'created', revision: recorded.revision, head: head(), draft: { ...server.draft } };
      }
      if (server.draft.draftVersion !== input.draftVersion) {
        return { kind: 'conflict', server: { ...server.draft } };
      }
      if (head() === 0 && server.draft.content === '') {
        // An empty draft on a document without a revision: a no-op, and no key recorded.
        return { kind: 'created', head: 0, draft: { ...server.draft } };
      }
      if (server.draft.content !== server.revisions[head() - 1]?.text) {
        if (head() !== input.baseRevision) {
          return { kind: 'stale', head: head() };
        }
        server.revisions.push({ text: server.draft.content, name: input.name });
      }
      server.keys.set(input.idempotencyKey, { body, revision: head() });

      return { kind: 'created', revision: head(), head: head(), draft: { ...server.draft } };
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
    expect(api.server.overflowed).toBe(false);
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
      versions: { waiting: 0, head: 3, running: false },
    });
  });

  it('says that a run is in flight until it ends, also after its last version left the waiting ones', async () => {
    autosave.edit('One');
    expect(await autosave.flush()).toBe('saved');
    queue.enqueue('One');
    void autosave.flush();
    expect(autosave.getSnapshot()).toMatchObject({ status: 'saving', versions: { waiting: 1, running: true } });
    await vi.advanceTimersByTimeAsync(0);

    // Every state between the click and the end of the run is a run in flight; no draft save of its own was sent.
    const run = states.slice(states.findIndex((state) => state.versions?.running === true));
    const end = run.findIndex((state) => state.versions?.running !== true);
    expect(run.slice(0, end).every((state) => state.status === 'saving')).toBe(true);
    expect(run.slice(0, end).some((state) => state.versions?.waiting === 0)).toBe(true);
    expect(run[end]).toMatchObject({ status: 'saved', versions: { waiting: 0, head: 2, running: false } });
  });

  it('runs the queue only once it is ready: the local text goes first, and nothing is sent while only versions wait', async () => {
    autosave.dispose();
    let ready = false;
    const sent: string[] = [];
    autosave = createAutosave({
      base: { content: 'Once', draftVersion: 1 },
      save: async (draft) => {
        sent.push(`draft ${draft.content}`);
        const result = await api.saveDraft(draft);
        // The first save creates the document: the queue may run from then on.
        ready = true;
        return result;
      },
      debounceMs: 500,
      versions: { queue, head: 1, ready: () => ready },
    });
    states = [autosave.getSnapshot()];
    autosave.subscribe(() => states.push(autosave.getSnapshot()));

    // Only a version waits, the text is the base: nothing is sent, however long.
    queue.enqueue('Once', 'unchanged');
    void autosave.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.server.sent).toEqual([]);
    expect(autosave.getSnapshot()).toMatchObject({ status: 'unsaved', versions: { waiting: 1, running: false } });

    // A text to save: it goes first, then the queue runs.
    autosave.edit('One');
    queue.enqueue('One', 'first');
    expect(await autosave.flush()).toBe('saved');
    expect(sent).toEqual(['draft One']);
    expect(texts()).toEqual(['Once', 'One']);
    expect(api.server.revisions.at(-1)).toEqual({ text: 'One', name: 'first' });
  });

  it('runs a version queued with no text change since the last save', async () => {
    autosave.edit('One');
    expect(await autosave.flush()).toBe('saved');
    queue.enqueue('One', 'named');
    expect(autosave.getSnapshot()).toMatchObject({ status: 'unsaved', versions: { waiting: 1, head: 1 } });

    await vi.advanceTimersByTimeAsync(500);
    expect(api.server.revisions.at(-1)).toEqual({ text: 'One', name: 'named' });
    expect(autosave.getSnapshot()).toMatchObject({
      status: 'saved',
      content: 'One',
      versions: { waiting: 0, head: 2 },
    });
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

  it("takes the draft a replayed version request answers: another device's is a conflict, never saved", async () => {
    autosave.edit('V');
    queue.enqueue('V');
    // The version is created, its answer lost; another device then writes the draft.
    api.server.next = ['up', 'lost'];
    expect(await autosave.flush()).toBe('failed');
    api.elsewhere('Theirs');

    await vi.advanceTimersByTimeAsync(1000);
    expect(texts()).toEqual(['Once', 'V']);
    expect(api.server.draft).toEqual({ content: 'Theirs', draftVersion: 3 });
    expect(autosave.getSnapshot()).toMatchObject({
      status: 'conflict',
      content: 'V',
      server: { content: 'Theirs', draftVersion: 3 },
      versions: { waiting: 0, head: 2 },
    });
    expect(states.some((state) => state.status === 'saved' && state.content === 'V')).toBe(false);
  });

  it('takes the counter a replayed version request answers when the draft still holds its text', async () => {
    autosave.edit('V');
    queue.enqueue('V');
    api.server.next = ['up', 'lost'];
    expect(await autosave.flush()).toBe('failed');
    api.elsewhere('V');

    await vi.advanceTimersByTimeAsync(1000);
    expect(autosave.getSnapshot()).toMatchObject({ status: 'saved', base: { content: 'V', draftVersion: 3 } });
    expect(texts()).toEqual(['Once', 'V']);
  });

  it('reads the queue itself when a listener before it hands a read to the machine', async () => {
    autosave.dispose();
    queue = createVersionQueue({ saveDraft: api.saveDraft, createVersion: api.createVersion, newKey: () => 'key' });
    let read: Draft | undefined;
    queue.subscribe(() => {
      if (read !== undefined) {
        autosave.refresh(read);
      }
    });
    autosave = createAutosave({
      base: { content: 'Once', draftVersion: 1 },
      save: api.saveDraft,
      debounceMs: 500,
      versions: { queue, head: 1 },
    });
    api.elsewhere('Theirs');
    read = { content: 'Theirs', draftVersion: 2 };
    queue.enqueue('V');
    read = undefined;

    await vi.advanceTimersByTimeAsync(5000);
    expect(autosave.getSnapshot()).toMatchObject({
      status: 'conflict',
      content: 'Once',
      server: { content: 'Theirs', draftVersion: 2 },
    });
    expect(queue.getSnapshot().held).toMatchObject([{ text: 'V', reason: 'conflict' }]);
    expect(api.server.draft.content).toBe('Theirs');
  });

  it("shows a conflict the run met while the local text is refused, and settles a flush on the run's outcome", async () => {
    api.server.tooLarge.add('Huge');
    autosave.edit('Huge');
    expect(await autosave.flush()).toBe('rejected');
    queue.enqueue('V');
    let atSettle: string[] = [];
    const first = autosave.flush().then((outcome) => {
      atSettle = texts();

      return outcome;
    });
    expect(await first).toBe('rejected');
    expect(atSettle).toEqual(['Once', 'V']);

    queue.enqueue('W');
    api.elsewhere('Theirs');
    expect(await autosave.flush()).toBe('conflict');
    expect(autosave.getSnapshot()).toMatchObject({ status: 'conflict', content: 'Huge' });
    expect(queue.getSnapshot().held).toMatchObject([{ text: 'W', reason: 'conflict' }]);
  });

  it('shows the newest draft it knows when the run meets a conflict', async () => {
    autosave.edit('V');
    queue.enqueue('V');
    api.elsewhere('Theirs');
    api.server.arrives = (input) => {
      if (!isVersionRequest(input)) {
        autosave.refresh({ content: 'Newer', draftVersion: 3 });
      }
    };
    expect(await autosave.flush()).toBe('conflict');
    expect(autosave.getSnapshot()).toMatchObject({ status: 'conflict', server: { content: 'Newer', draftVersion: 3 } });
  });

  it('creates a version queued during a run, and one queued during the backoff, in order', async () => {
    api.server.arrives = (input) => {
      if (isVersionRequest(input) && queue.getSnapshot().waiting.length === 1 && texts().length === 1) {
        autosave.edit('W');
        queue.enqueue('W');
      }
    };
    autosave.edit('V');
    queue.enqueue('V');
    expect(await autosave.flush()).toBe('saved');
    expect(texts()).toEqual(['Once', 'V', 'W']);

    api.server.arrives = () => undefined;
    api.server.down = true;
    autosave.edit('X');
    queue.enqueue('X');
    expect(await autosave.flush()).toBe('failed');
    const sent = api.server.sent.length;
    autosave.edit('Y');
    queue.enqueue('Y');
    api.server.down = false;
    // The edit replaces the retry by the debounce, as without a queue; the version waits for it.
    await vi.advanceTimersByTimeAsync(499);
    expect(api.server.sent).toHaveLength(sent);
    await vi.advanceTimersByTimeAsync(1);
    expect(texts()).toEqual(['Once', 'V', 'W', 'X', 'Y']);
    expect(autosave.getSnapshot()).toMatchObject({ status: 'saved', content: 'Y' });
  });

  it('stops on a read of another draft after a lost version request, without writing over it', async () => {
    autosave.edit('V');
    queue.enqueue('V');
    api.server.next = ['up', 'lost'];
    expect(await autosave.flush()).toBe('failed');
    api.elsewhere('Theirs');
    autosave.refresh({ content: 'Theirs', draftVersion: 3 });

    await vi.advanceTimersByTimeAsync(5000);
    expect(autosave.getSnapshot()).toMatchObject({ status: 'conflict', content: 'V' });
    // Created before its answer was lost, it is held all the same: kept to copy or discard, never sent again.
    expect(queue.getSnapshot().held).toMatchObject([{ text: 'V', reason: 'conflict' }]);
    expect(texts()).toEqual(['Once', 'V']);
    expect(api.server.draft.content).toBe('Theirs');
  });

  it('goes on after a version refused for good', async () => {
    api.server.tooLarge.add('Huge');
    queue.enqueue('Huge');
    autosave.edit('V');
    queue.enqueue('V');
    expect(await autosave.flush()).toBe('saved');
    expect(texts()).toEqual(['Once', 'V']);
    expect(queue.getSnapshot().held).toMatchObject([{ text: 'Huge', reason: 'refused' }]);
  });

  it("takes a replay answering the text it started from, on a newer counter, as this device's draft", async () => {
    autosave.edit('V');
    queue.enqueue('V');
    autosave.edit('Latest');
    api.server.next = ['up', 'lost'];
    expect(await autosave.flush()).toBe('failed');
    const sent = api.server.sent.length;
    // Another device writes its text, then puts back the text the run will start from.
    api.elsewhere('Theirs');
    api.elsewhere('V');

    await vi.advanceTimersByTimeAsync(1000);
    expect(texts()).toEqual(['Once', 'V']);
    expect(api.server.sent.slice(sent)).toMatchObject([
      { idempotencyKey: 'key-1' },
      { content: 'Latest', draftVersion: 4 },
    ]);
    expect(autosave.getSnapshot()).toMatchObject({ status: 'saved', base: { content: 'Latest', draftVersion: 5 } });
  });

  describe('a listener of the queue called before the machine', () => {
    let listener: () => void;

    beforeEach(() => {
      autosave.dispose();
      queue = createVersionQueue({ saveDraft: api.saveDraft, createVersion: api.createVersion, newKey: () => 'key' });
      listener = () => undefined;
      queue.subscribe(() => listener());
      autosave = createAutosave({
        base: { content: 'Once', draftVersion: 1 },
        save: api.saveDraft,
        debounceMs: 500,
        versions: { queue, head: 1 },
      });
      states = [autosave.getSnapshot()];
      autosave.subscribe(() => states.push(autosave.getSnapshot()));
    });

    it('holds a version queued in a conflict before a resolve it calls clears it', async () => {
      api.elsewhere('Theirs');
      autosave.edit('Mine');
      expect(await autosave.flush()).toBe('conflict');
      listener = () => {
        listener = () => undefined;
        autosave.resolve('Merged', { content: 'Theirs', draftVersion: 2 });
      };
      queue.enqueue('V');

      expect(await autosave.flush()).toBe('saved');
      expect(queue.getSnapshot().held).toMatchObject([{ text: 'V', reason: 'conflict' }]);
      expect(api.server.sent.filter((input) => !isVersionRequest(input) && input.content === 'V')).toEqual([]);
      expect(texts()).toEqual(['Once']);
      expect(api.server.draft.content).toBe('Merged');
    });

    it('answers disposed to a flush it calls when a subscriber disposes the machine as it catches up', async () => {
      let outcome: string | undefined;
      autosave.subscribe(() => autosave.dispose());
      listener = () => {
        void autosave.flush().then((settled) => {
          outcome = settled;
        });
      };
      queue.enqueue('V');
      await vi.advanceTimersByTimeAsync(0);

      expect(outcome).toBe('disposed');
    });

    it('holds a version queued in a conflict before a dispose it calls', async () => {
      api.elsewhere('Theirs');
      autosave.edit('Mine');
      expect(await autosave.flush()).toBe('conflict');
      listener = () => autosave.dispose();
      queue.enqueue('V');

      expect(queue.getSnapshot()).toMatchObject({ waiting: [], held: [{ text: 'V', reason: 'conflict' }] });
    });

    it('never reads saved with a version just queued', () => {
      const read: AutosaveState[] = [];
      listener = () => read.push(autosave.getSnapshot());
      queue.enqueue('V');

      expect(read[0]).toMatchObject({ status: 'unsaved', versions: { waiting: 1 } });
    });
  });

  it("drops a run's conflict when a newer read holds the local text", async () => {
    autosave.edit('V');
    queue.enqueue('V');
    autosave.edit('Mine');
    api.elsewhere('Theirs');
    // The 409 carries `Theirs@2`; before it is delivered, another device writes `Mine` and a read brings it.
    api.server.answered = (input, answer) => {
      if (!isVersionRequest(input) && input.content === 'V') {
        expect(answer).toEqual({ kind: 'conflict', server: { content: 'Theirs', draftVersion: 2 } });
        api.elsewhere('Mine');
        autosave.refresh({ content: 'Mine', draftVersion: 3 });
      }
    };

    expect(await autosave.flush()).toBe('saved');
    expect(autosave.getSnapshot()).toMatchObject({ status: 'saved', base: { content: 'Mine', draftVersion: 3 } });
    expect(queue.getSnapshot().held).toMatchObject([{ text: 'V', reason: 'conflict' }]);
  });

  it('leaves the versions waiting behind an unknown save while the local text is refused, until it changes', async () => {
    api.server.tooLarge.add('Huge');
    autosave.edit('Huge');
    expect(await autosave.flush()).toBe('rejected');
    autosave.edit('B');
    api.server.next = ['down'];
    expect(await autosave.flush()).toBe('failed');
    autosave.edit('Huge');
    queue.enqueue('V');
    const sent = api.server.sent.length;

    // Known limit: the refused text is never sent again, and the unknown save is not settled without it.
    expect(await autosave.flush()).toBe('rejected');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.server.sent).toHaveLength(sent);
    expect(autosave.getSnapshot()).toMatchObject({ status: 'rejected', versions: { waiting: 1 } });

    // An accepted text: its save settles the unknown one, then the version, then the text again on what it confirmed.
    autosave.edit('Accepted');
    expect(await autosave.flush()).toBe('saved');
    expect(api.server.sent.slice(sent)).toMatchObject([
      { content: 'Accepted', draftVersion: 1 },
      { content: 'V', draftVersion: 2 },
      { idempotencyKey: 'key-1' },
      { content: 'Accepted', draftVersion: 3 },
    ]);
    expect(texts()).toEqual(['Once', 'V']);
    expect(api.server.draft).toEqual({ content: 'Accepted', draftVersion: 4 });
  });
});
