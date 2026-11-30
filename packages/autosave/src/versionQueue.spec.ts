import { describe, expect, it } from 'vitest';
import type { Draft, SaveResult } from './autosave.js';
import {
  createVersionQueue,
  type Confirmed,
  type VersionQueue,
  type VersionRequest,
  type VersionResult,
} from './versionQueue.js';

type Mode = 'up' | 'down' | 'lost';

/**
 * A fake API with the rules of `PUT /documents/:id/draft` and `POST /documents/:id/revisions` (idempotency key
 * included). Each request takes the next mode of `next`, or `down` while `down` is set, `up` otherwise: `down` fails
 * without reaching the server, `lost` is applied and its answer lost. It fails the test if a request starts while
 * another one is in flight.
 */
const fakeServer = () => {
  const server = {
    draft: { content: 'Once', draftVersion: 1 } as Draft,
    revisions: [{ text: 'Once', name: undefined as string | undefined }],
    keys: new Map<string, { body: string; revision: number }>(),
    deleted: false,
    next: [] as Mode[],
    down: false,
    tooLarge: new Set<string>(),
    sent: [] as (Draft | VersionRequest)[],
  };
  const head = () => server.revisions.length;
  let inFlight = false;

  const request = async <T>(input: Draft | VersionRequest, apply: () => T): Promise<T> => {
    if (inFlight) {
      throw new Error('A request was sent while another one was in flight');
    }
    inFlight = true;
    server.sent.push(input);
    await Promise.resolve();
    inFlight = false;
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
        if (recorded.body !== body) {
          return { kind: 'rejected', error: '422', permanent: false };
        }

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

const start = () => {
  const api = fakeServer();
  let keys = 0;
  const queue: VersionQueue = createVersionQueue({
    saveDraft: api.saveDraft,
    createVersion: api.createVersion,
    newKey: () => `key-${++keys}`,
  });
  const from: Confirmed = { draft: { content: 'Once', draftVersion: 1 }, head: 1 };

  return { ...api, queue, from };
};

describe('createVersionQueue', () => {
  it('creates the versions in order, each with its own text and name, and hands back what the server confirmed', async () => {
    const { server, queue, from } = start();
    queue.enqueue('One', 'first');
    queue.enqueue('Two');
    queue.enqueue('Three', 'third');

    const result = await queue.run(from);

    expect(server.revisions.slice(1)).toEqual([
      { text: 'One', name: 'first' },
      { text: 'Two', name: undefined },
      { text: 'Three', name: 'third' },
    ]);
    expect(result).toEqual({ kind: 'done', confirmed: { draft: { content: 'Three', draftVersion: 4 }, head: 4 } });
    expect(queue.getSnapshot()).toEqual({ waiting: [], held: [] });
  });

  it('keeps the text of the click, whatever is typed after it', async () => {
    const { server, queue, from } = start();
    let onScreen = 'Typed';
    queue.enqueue(onScreen);
    onScreen += ' and more';

    await queue.run(from);

    expect(server.revisions.at(-1)?.text).toBe('Typed');
    expect(onScreen).toBe('Typed and more');
  });

  it('keeps every version waiting while the server is unreachable, and sends a lost version request again as it was', async () => {
    const { server, queue, from } = start();
    queue.enqueue('One', 'first');
    queue.enqueue('Two');
    // The draft save is answered; the version request is applied and its answer lost.
    server.next = ['up', 'lost'];
    const lost = await queue.run(from);
    const request = server.sent[1];

    expect(lost).toMatchObject({ kind: 'failed', confirmed: { draft: { content: 'One', draftVersion: 2 }, head: 1 } });
    expect(queue.getSnapshot().waiting.map((version) => version.text)).toEqual(['One', 'Two']);
    server.down = true;
    expect((await queue.run(lost.confirmed)).kind).toBe('failed');
    expect(queue.getSnapshot().waiting).toHaveLength(2);
    server.down = false;
    const result = await queue.run(lost.confirmed);

    expect(server.sent[2]).toEqual(request);
    expect(server.sent[3]).toEqual(request);
    expect(server.revisions).toEqual([
      { text: 'Once', name: undefined },
      { text: 'One', name: 'first' },
      { text: 'Two', name: undefined },
    ]);
    expect(result).toEqual({ kind: 'done', confirmed: { draft: { content: 'Two', draftVersion: 3 }, head: 3 } });
  });

  it('saves a draft whose answer was lost again, and creates its version once', async () => {
    const { server, queue, from } = start();
    queue.enqueue('One');
    server.next = ['lost'];
    const lost = await queue.run(from);

    expect(server.sent).toEqual([{ content: 'One', draftVersion: 1 }]);
    expect(lost.confirmed).toEqual(from);
    const result = await queue.run(lost.confirmed);

    expect(server.sent[1]).toEqual({ content: 'One', draftVersion: 1 });
    expect(server.revisions.map((revision) => revision.text)).toEqual(['Once', 'One']);
    expect(result).toEqual({ kind: 'done', confirmed: { draft: { content: 'One', draftVersion: 2 }, head: 2 } });
  });

  it("holds every waiting version on another device's draft, and creates nothing more", async () => {
    const { server, queue, from, elsewhere } = start();
    queue.enqueue('One');
    queue.enqueue('Two', 'second');
    server.next = ['lost'];
    const lost = await queue.run(from);
    elsewhere('Theirs');
    const result = await queue.run(lost.confirmed);

    expect(result).toEqual({ kind: 'conflict', server: { content: 'Theirs', draftVersion: 3 }, confirmed: from });
    expect(server.draft.content).toBe('Theirs');
    expect(server.revisions.map((revision) => revision.text)).toEqual(['Once']);
    expect(queue.getSnapshot()).toEqual({
      waiting: [],
      held: [
        { id: 'key-1', text: 'One', name: undefined, reason: 'conflict' },
        { id: 'key-2', text: 'Two', name: 'second', reason: 'conflict' },
      ],
    });
  });

  it('keeps a version created before the answer was lost, and holds the ones after it', async () => {
    const { server, queue, from, elsewhere } = start();
    queue.enqueue('One');
    queue.enqueue('Two');
    server.next = ['up', 'lost'];
    const lost = await queue.run(from);
    elsewhere('Theirs');
    const result = await queue.run(lost.confirmed);

    // The lost request answers the version it made; the next text is not written over the other device's draft.
    expect(result).toMatchObject({
      kind: 'conflict',
      confirmed: { draft: { content: 'One', draftVersion: 2 }, head: 2 },
    });
    expect(server.revisions.map((revision) => revision.text)).toEqual(['Once', 'One']);
    expect(server.draft.content).toBe('Theirs');
    expect(queue.getSnapshot()).toMatchObject({ waiting: [], held: [{ text: 'Two', reason: 'conflict' }] });
  });

  it('goes on when only the counter moved and the draft still holds the version text', async () => {
    const { server, queue, from } = start();
    queue.enqueue('One');
    // The version request never arrives; meanwhile the same text is saved again on the current counter.
    server.next = ['up', 'down'];
    const lost = await queue.run(from);
    server.draft = { content: 'One', draftVersion: 3 };
    const result = await queue.run(lost.confirmed);

    expect(server.revisions.map((revision) => revision.text)).toEqual(['Once', 'One']);
    expect(result).toEqual({ kind: 'done', confirmed: { draft: { content: 'One', draftVersion: 3 }, head: 2 } });
    expect(server.sent.slice(1)).toEqual([
      { name: undefined, draftVersion: 2, baseRevision: 1, idempotencyKey: 'key-1' },
      { name: undefined, draftVersion: 2, baseRevision: 1, idempotencyKey: 'key-1' },
      { name: undefined, draftVersion: 3, baseRevision: 1, idempotencyKey: 'key-2' },
    ]);
  });

  it('saves over a draft that holds the text the run started from', async () => {
    const { server, queue, from } = start();
    queue.enqueue('One');
    server.draft = { content: 'Latest', draftVersion: 2 };
    const result = await queue.run({ ...from, draft: { content: 'Latest', draftVersion: 1 } });

    expect(result.kind).toBe('done');
    expect(server.revisions.map((revision) => revision.text)).toEqual(['Once', 'One']);
  });

  it('retries on a head moved elsewhere, with a new key', async () => {
    const { server, queue, from } = start();
    server.revisions.push({ text: 'Older', name: undefined });
    queue.enqueue('One');
    const result = await queue.run(from);

    expect(result).toEqual({ kind: 'done', confirmed: { draft: { content: 'One', draftVersion: 2 }, head: 3 } });
    expect(server.sent.slice(-2)).toMatchObject([
      { baseRevision: 1, idempotencyKey: 'key-1' },
      { baseRevision: 2, idempotencyKey: 'key-2' },
    ]);
  });

  it('holds a refused version with its reason, and creates the next one', async () => {
    const { server, queue, from } = start();
    server.tooLarge.add('Huge');
    queue.enqueue('Huge', 'big');
    queue.enqueue('Two');
    const result = await queue.run(from);

    expect(result.kind).toBe('done');
    expect(server.revisions.map((revision) => revision.text)).toEqual(['Once', 'Two']);
    expect(queue.getSnapshot().held).toEqual([{ id: 'key-1', text: 'Huge', name: 'big', reason: 'refused' }]);
  });

  it('holds every waiting version when the document was deleted', async () => {
    const { server, queue, from } = start();
    server.deleted = true;
    queue.enqueue('One');
    queue.enqueue('Two');
    const result = await queue.run(from);

    expect(result).toMatchObject({ kind: 'deleted', confirmed: from });
    expect(queue.getSnapshot().held.map((version) => version.reason)).toEqual(['deleted', 'deleted']);
  });

  it('keeps a held version until it is discarded', async () => {
    const { server, queue, from } = start();
    server.tooLarge.add('Huge');
    queue.enqueue('Huge');
    await queue.run(from);
    await queue.run(from);
    const [held] = queue.getSnapshot().held;

    expect(held?.text).toBe('Huge');
    queue.discard('unknown');
    expect(queue.getSnapshot().held).toHaveLength(1);
    queue.discard(held?.id ?? '');
    expect(queue.getSnapshot().held).toHaveLength(0);
  });

  it('makes one version of the same text queued twice in a row, under the last name given', () => {
    const { queue } = start();
    queue.enqueue('One', 'first');
    queue.enqueue('One', '  ');
    expect(queue.getSnapshot().waiting).toMatchObject([{ text: 'One', name: 'first' }]);
    queue.enqueue('One', 'better');
    queue.enqueue('Two');
    queue.enqueue('One');

    expect(queue.getSnapshot().waiting).toMatchObject([
      { text: 'One', name: 'better' },
      { text: 'Two' },
      { text: 'One' },
    ]);
  });

  it('queues the same text again once its version request is on its way', async () => {
    const { server, queue, from } = start();
    queue.enqueue('One');
    server.next = ['up', 'lost'];
    await queue.run(from);
    queue.enqueue('One', 'named');

    expect(queue.getSnapshot().waiting).toMatchObject([{ text: 'One' }, { text: 'One', name: 'named' }]);
  });

  it('creates nothing for a text that already is the head, and drops it from the queue', async () => {
    const { server, queue, from } = start();
    queue.enqueue('Once', 'named');
    const result = await queue.run(from);

    expect(result).toMatchObject({ kind: 'done', confirmed: { head: 1 } });
    expect(server.revisions).toEqual([{ text: 'Once', name: undefined }]);
    expect(queue.getSnapshot().waiting).toEqual([]);
  });

  it('answers a run in progress, one request at a time', async () => {
    const { server, queue, from } = start();
    queue.enqueue('One');
    queue.enqueue('Two');
    const [first, second] = await Promise.all([queue.run(from), queue.run(from)]);

    expect(second).toBe(first);
    expect(server.sent).toHaveLength(4);
  });

  it('tells its listeners, and keeps plain data that can be stored and restored', async () => {
    const { server, queue, from, createVersion, saveDraft } = start();
    let changes = 0;
    queue.subscribe(() => changes++);
    queue.enqueue('One', 'first');
    server.next = ['up', 'lost'];
    await queue.run(from);
    expect(changes).toBe(2);

    const stored = JSON.parse(JSON.stringify(queue.getSnapshot())) as ReturnType<VersionQueue['getSnapshot']>;
    expect(stored).toEqual(queue.getSnapshot());
    const restored = createVersionQueue({ saveDraft, createVersion, newKey: () => 'new', initial: stored });
    await restored.run({ draft: { content: 'One', draftVersion: 2 }, head: 1 });

    expect(server.revisions.map((revision) => revision.text)).toEqual(['Once', 'One']);
    expect(restored.getSnapshot().waiting).toEqual([]);
  });
});
