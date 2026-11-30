# @reviewr/autosave

The autosave state machine: it sends the text being written as a document's draft, one request at a time, and says
what the editor should show (`saved`, `unsaved`, `saving`, `retrying`, `conflict`, `rejected`). Shared by the Reviewr
web and mobile apps. Framework-free on purpose: no HTTP, no React, no storage, no dependencies; runs on web, Node and
React Native (Hermes).

## Invariant

The status is `saved` only when the local text is the text of the newest confirmed draft the machine has been given.
A draft confirmed elsewhere (a read, a 409, a version save) is reconciled once no answer is pending, so nothing is called
saved while a request is in flight or a newer draft is waiting.

## Plugging in a client

```ts
import { createAutosave } from '@reviewr/autosave';

const autosave = createAutosave({
  base: { content, draftVersion }, // the server's draft the editor was opened on
  save: async (draft) => {
    // send draft.content based on draft.draftVersion; never called again before the previous call settles
    // answer { kind: 'saved', draftVersion }, { kind: 'conflict', server }, { kind: 'failed', error }
    // or { kind: 'rejected', error, permanent }; a rejected promise counts as 'failed'
  },
  debounceMs: 1000, // optional
  retryDelayMs: (attempt) => 1000 * 2 ** (attempt - 1), // optional, capped at 30 s by default
  timers: { setTimeout, clearTimeout }, // optional, defaults to the global ones
});

autosave.edit(text); // records the latest text and schedules a save
await autosave.flush(); // saves now: 'saved' | 'failed' | 'conflict' | 'rejected' | 'disposed'
autosave.resolve(merged, confirmed); // leaves a conflict with the reconciled text, based on a confirmed draft
autosave.refresh(confirmed, keepText); // a draft the server confirmed elsewhere
autosave.getSnapshot(); // the current state, the same object until something changes (useSyncExternalStore)
const unsubscribe = autosave.subscribe(listener);
autosave.dispose(); // cancels timers, ignores the answer in flight, settles pending flushes as 'disposed'
```

The package declares no DOM or Node types (`lib: ES2023`): the only host functions it uses are `setTimeout` and
`clearTimeout`, declared for its own compilation in `src/timers.d.ts`.

## The queue of versions

`createVersionQueue` (in `src/versionQueue.ts`) keeps the "Save version" clicks made while the server cannot be reached,
and creates them in order once it can. Nothing uses it yet: the editors will, in a later pull request.

```ts
import { createVersionQueue } from '@reviewr/autosave';

const queue = createVersionQueue({
  saveDraft, // PUT /documents/:id/draft, answered as the machine's `save` is
  createVersion, // POST /documents/:id/revisions: 'created' | 'conflict' | 'stale' | 'failed' | 'rejected'
  newKey: () => crypto.randomUUID(),
});

queue.enqueue(textOnScreen, name); // at the click
const result = await queue.run({ draft, head }); // from what the server last confirmed
// result.kind: 'done' | 'failed' | 'conflict' | 'deleted'; result.confirmed: the draft and head to go on from
queue.getSnapshot(); // { waiting, held }, plain data
queue.discard(heldVersion.id);
```

What it guarantees:

- each version holds the text and name given at the click, takes its idempotency key then, and is created in the order
  of the clicks: its text is saved as the draft, then that draft is made a version. One request is in flight at a time;
- an unreachable server or a 5xx leaves the version, and the ones after it, waiting. A version request whose answer was
  lost is sent again exactly as it was (same key, same body), so the server answers the revision it made, if any; a
  draft save whose answer was lost is sent again on the same counter, which the server answers as saved;
- no queued text is written over another device's draft: only the text the run started from (the caller vouches for it)
  is written over. A draft holding any other text, a later waiting version's included, holds every waiting version
  (`conflict`). A draft whose counter alone moved, still holding the version's text, is no conflict: the request is sent
  again on the server's counter, with a new key. So is a head moved elsewhere. Versions already created stay;
- a version request is kept on its version before it leaves, so a snapshot taken at any moment sends it again as it was.
  A run hands back every counter and head the server reported, also when it then fails;
- a version refused for good is held (`refused`) and the next one goes on; a deleted document holds every waiting
  version (`deleted`). A held version keeps its text and name until `discard`;
- the same text queued twice in a row is one version, as long as its requests have not left: the last name given wins,
  a blank name keeps the earlier one. A text that already is the head creates nothing, and its name is ignored.

What the caller must do: pass the draft and head it last confirmed to `run`, save no draft while a run is in flight, then
save the latest text as the draft from `result.confirmed`. The queue only lives in memory for now, and it retries
nothing by itself: the caller runs it again when the server is back.

## Tests on Hermes

The phone runs the machine on Hermes. `pnpm --filter @reviewr/autosave test:hermes` runs the **same cases** as Vitest on
the Hermes VM React Native ships, from source and from bytecode, after a run on Node; the CI's `hermes` job does it on
every push. The tooling, its harness and its limits are described in [the merge package](../merge/README.md#tests-on-hermes).

## Developing

The apps use the built package (`dist`), not its sources. `pnpm install` and `pnpm build` build it; `pnpm dev:web` only
starts Vite. While changing the machine with an app running, keep the package rebuilding beside it:

```sh
pnpm --filter @reviewr/autosave dev
```
