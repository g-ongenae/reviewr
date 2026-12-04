import { randomUUID as newId } from 'node:crypto';
import type { SavedVersion } from '@reviewr/shared';
import { ApiError, NetworkError, revisionNameMaxLength } from '@reviewr/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDrafts } from './drafts';
import { FakeApi } from './fakeApi';
import { createVersionName, savedVersionName, versionNameToSend } from './versionName';

const debounceMs = 1000;

/** An editor on a fake server, its text changed since revision 1 and saved as a draft, and its name field. */
const setup = async () => {
  const server = new FakeApi('base');
  const drafts = createDrafts({
    api: server,
    report: { reportSuccess: () => undefined, reportError: () => undefined },
    onDraft: () => undefined,
    onDocument: () => undefined,
    debounceMs,
    now: () => new Date('2026-11-20T10:00:00Z'),
    newId,
  });
  const entry = drafts.open(server.read());
  drafts.hold('doc');
  entry.autosave.edit('base and more');
  await vi.advanceTimersByTimeAsync(debounceMs);
  const field = createVersionName();
  const getRevision = vi.spyOn(server, 'getRevision');
  // As the screen reads it.
  const readName = vi.fn((saved: SavedVersion) =>
    savedVersionName(saved, (documentId, revision) => server.getRevision(documentId, revision)),
  );
  const save = () =>
    field.save(
      (name) => drafts.saveVersion('doc', server.document.revision, name),
      (saved) => readName(saved),
    );
  return { server, entry, field, save, readName, getRevision };
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('versionNameToSend', () => {
  it('trims the name, and a blank one is no name', () => {
    expect(versionNameToSend('  The gull arrives ')).toBe('The gull arrives');
    expect(versionNameToSend('')).toBeUndefined();
    expect(versionNameToSend(' \n\t ')).toBeUndefined();
  });

  it('cuts a name past the server’s limit', () => {
    expect(versionNameToSend('a'.repeat(revisionNameMaxLength + 10))).toHaveLength(revisionNameMaxLength);
  });
});

describe('createVersionName', () => {
  it('saves without a name while the field is closed: one tap, as before', async () => {
    const { server, field, save, readName } = await setup();
    expect(field.getSnapshot()).toEqual({ open: false, value: '', saving: false });
    await save();
    expect(server.revisions.at(-1)).toMatchObject({ revision: 2, content: 'base and more', name: undefined });
    expect(readName).not.toHaveBeenCalled();
  });

  it('saves with the name typed, then closes and empties the field for the next version', async () => {
    const { server, entry, field, save } = await setup();
    field.toggle();
    field.edit('  The gull arrives ');
    const saving = save();
    expect(field.getSnapshot()).toMatchObject({ open: true, value: '  The gull arrives ', saving: true });
    await saving;
    expect(server.revisions.at(-1)).toMatchObject({ revision: 2, name: 'The gull arrives' });
    expect(field.getSnapshot()).toEqual({ open: false, value: '', saving: false });

    // The next version has no name, unless the writer gives one.
    entry.autosave.edit('base and more again');
    await vi.advanceTimersByTimeAsync(debounceMs);
    await save();
    expect(server.revisions.at(-1)).toMatchObject({ revision: 3, name: undefined });
  });

  it('saves a blank name as no name', async () => {
    const { server, field, save } = await setup();
    field.toggle();
    field.edit('   ');
    await save();
    expect(server.revisions.at(-1)).toMatchObject({ revision: 2, name: undefined });
    expect(field.getSnapshot().open).toBe(false);
  });

  it.each(['different name', 'failed read'])('keeps a typed name after a successful save with a %s', async (result) => {
    const { field, save, readName } = await setup();
    field.toggle();
    field.edit('  The gull arrives ');
    if (result === 'different name') readName.mockResolvedValueOnce('Another writer’s name');
    else readName.mockRejectedValueOnce(new NetworkError(new TypeError('Network request failed')));

    await expect(save()).resolves.toMatchObject({ revision: 2 });
    expect(field.getSnapshot()).toEqual({
      open: true,
      value: '  The gull arrives ',
      saving: false,
      unconfirmed: true,
    });
  });

  it('keeps the name typed when the version is refused, to save again with one tap', async () => {
    const { server, field, save } = await setup();
    field.toggle();
    field.edit('The gull arrives');
    server.failing = new ApiError(500, { statusCode: 500, message: 'Internal Server Error' });
    await expect(save()).rejects.toBeInstanceOf(ApiError);
    expect(field.getSnapshot()).toEqual({ open: true, value: 'The gull arrives', saving: false });
    expect(server.revisions).toHaveLength(1);

    server.failing = undefined;
    await save();
    expect(server.revisions.at(-1)).toMatchObject({ revision: 2, name: 'The gull arrives' });
  });

  it('keeps the name typed when the server is unreachable and the draft cannot be saved', async () => {
    const { server, entry, field, save } = await setup();
    field.toggle();
    field.edit('The gull arrives');
    entry.autosave.edit('base and more, offline');
    server.failing = new NetworkError(new TypeError('Network request failed'));
    expect(await save()).toBeUndefined();
    expect(field.getSnapshot()).toEqual({ open: true, value: 'The gull arrives', saving: false });
  });

  it('keeps the field as it is while a version is saved', async () => {
    const { server, field, save } = await setup();
    field.toggle();
    field.edit('The gull arrives');
    server.paused = true;
    const saving = save();
    await vi.advanceTimersByTimeAsync(0);
    field.edit('Something else');
    field.toggle();
    expect(field.getSnapshot()).toEqual({ open: true, value: 'The gull arrives', saving: true });
    server.paused = false;
    server.release();
    await saving;
    expect(server.revisions.at(-1)).toMatchObject({ name: 'The gull arrives' });
  });

  describe('reads the name on the revision the request saved', () => {
    const gull = 'The gull arrives';
    /** Names the version saved elsewhere last. */
    const named = (server: FakeApi, name: string) => {
      server.revisions.at(-1)!.name = name;
    };
    /** Saves with the name typed; the server makes the version, and its answer is lost. */
    const lost = async ({ server, field, save }: Awaited<ReturnType<typeof setup>>) => {
      field.toggle();
      field.edit(gull);
      server.lostVersionAnswers = 1;
      await expect(save()).rejects.toBeInstanceOf(NetworkError);
      expect(field.getSnapshot()).toEqual({ open: true, value: gull, saving: false });
    };

    it('an ordinary answer: the version saved is the head', async () => {
      const { field, save, getRevision } = await setup();
      field.toggle();
      field.edit(gull);
      expect(await save()).toMatchObject({ revision: 2, savedRevision: 2 });
      expect(getRevision).toHaveBeenCalledWith('doc', 2);
      expect(field.getSnapshot()).toEqual({ open: false, value: '', saving: false });
    });

    it('a request sent again, answered with a later head: its own version took the name', async () => {
      const setupResult = await setup();
      const { server, field, save, getRevision } = setupResult;
      await lost(setupResult);
      server.otherVersion('a later version');
      named(server, 'Their name');

      expect(await save()).toMatchObject({ revision: 3, savedRevision: 2 });
      expect(getRevision).toHaveBeenCalledWith('doc', 2);
      expect(field.getSnapshot()).toEqual({ open: false, value: '', saving: false });
    });

    it('a request sent again, answered with a later head of the same name: its own version did not take it', async () => {
      const setupResult = await setup();
      const { server, field, save } = setupResult;
      // The same text, saved as a version elsewhere first: the request saves nothing and its name is ignored.
      server.otherVersion('base and more');
      await lost(setupResult);
      server.otherVersion('a later version');
      named(server, gull);

      expect(await save()).toMatchObject({ revision: 3, savedRevision: 2 });
      expect(server.revisions[1]?.name).toBeUndefined();
      expect(field.getSnapshot()).toEqual({ open: true, value: gull, saving: false, unconfirmed: true });
    });

    it.each([
      ['an unnamed head', undefined, true],
      ['a head of another name', 'Their name', true],
      ['a head of the same name', gull, undefined],
    ])('a draft that already is %s saves nothing and ignores the name', async (_, headName, unconfirmed) => {
      const { server, field, save } = await setup();
      server.otherVersion('base and more');
      if (headName !== undefined) named(server, headName);
      field.toggle();
      field.edit(gull);

      expect(await save()).toMatchObject({ revision: 2, savedRevision: 2 });
      expect(server.revisions).toHaveLength(2);
      expect(server.revisions[1]?.name).toBe(headName);
      // Confirmed only when the version of this text carries the name.
      expect(field.getSnapshot()).toEqual(
        unconfirmed
          ? { open: true, value: gull, saving: false, unconfirmed }
          : { open: false, value: '', saving: false },
      );
    });
  });

  it('forgets the name when the writer closes the field', () => {
    const field = createVersionName();
    const listener = vi.fn();
    field.subscribe(listener);
    field.toggle();
    field.edit('The gull arrives');
    field.toggle();
    expect(field.getSnapshot()).toEqual({ open: false, value: '', saving: false });
    field.toggle();
    expect(field.getSnapshot()).toEqual({ open: true, value: '', saving: false });
    expect(listener).toHaveBeenCalledTimes(4);
  });
});

describe('savedVersionName', () => {
  const getRevision = vi.fn(async (documentId: string, revision: number) => ({
    documentId,
    revision,
    title: null,
    name: `Version ${revision}`,
    content: '',
    createdAt: '2026-11-20T10:00:00Z',
  }));
  const answer = (revision: number, savedRevision?: number | null): SavedVersion => ({
    ...new FakeApi('base').read(),
    revision,
    ...(savedRevision === undefined ? {} : { savedRevision }),
  });

  beforeEach(() => getRevision.mockClear());

  it('is no name when nothing was saved, without a read', async () => {
    expect(await savedVersionName(answer(0, null), getRevision)).toBeNull();
    expect(await savedVersionName(answer(0), getRevision)).toBeNull();
    expect(getRevision).not.toHaveBeenCalled();
  });

  it('is the head’s name in an answer without savedRevision (a request without a key)', async () => {
    expect(await savedVersionName(answer(3), getRevision)).toBe('Version 3');
    expect(getRevision).toHaveBeenCalledWith('doc', 3);
  });

  it('is the name of savedRevision, not of a later head', async () => {
    expect(await savedVersionName(answer(3, 2), getRevision)).toBe('Version 2');
    expect(getRevision).toHaveBeenCalledWith('doc', 2);
  });
});
