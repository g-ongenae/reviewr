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
  timers: { setTimeout, clearTimeout }, // optional, defaults to the global ones; must not call back into the machine synchronously
  versions: { queue, head }, // optional: a version queue (below) and the head revision the editor was opened on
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
and creates them in order once it can. The machine runs it when given one (below); the web app's registry gives every document one, though nothing queues a version yet.

```ts
import { createVersionQueue } from '@reviewr/autosave';

const queue = createVersionQueue({
  saveDraft, // PUT /documents/:id/draft, answered as the machine's `save` is
  createVersion, // POST /documents/:id/revisions: 'created' (with the draft answered) | 'conflict' | 'stale' | 'failed' | 'rejected'
  newKey: () => crypto.randomUUID(),
});

queue.enqueue(textOnScreen, name); // at the click
const result = await queue.run({ draft, head }); // from what the server last confirmed
// result.kind: 'done' | 'failed' | 'conflict' | 'deleted'; result.confirmed: the draft and head to go on from
queue.getSnapshot(); // { waiting, held }, plain data
queue.discard(heldVersion.id);
queue.holdAll('conflict'); // the caller stopped by a path of its own: every waiting version is held (not during a run)
```

What it guarantees:

- each version holds the text and name given at the click, takes its idempotency key then, and is created in the order
  of the clicks: its text is saved as the draft, then that draft is made a version. One request is in flight at a time;
- an unreachable server or a 5xx leaves the version, and the ones after it, waiting. A version request whose answer was
  lost is sent again exactly as it was (same key, same body), so the server answers the revision it made, if any, with
  the draft as it is now, which the rule below judges, the version counting as created. A draft save whose answer was
  lost is sent again by the next run on the counter of the draft the caller gives it: the same one, unless a newer read
  moved it first. The server answers it as saved while its draft still holds that text, and with a 409 once another
  text moved the counter, which the rule below judges too. A keyed replay keeps its key; a version request rebuilt
  after a refusal takes a new one; a draft save has none;
- a draft that holds the text the run started from, whatever its counter, is this device's: the caller vouches for
  that text, and a draft holding it loses nothing of another device's, even one that wrote another text and put that
  one back. The run writes over it, and over a draft holding the version's own text (its counter alone moved, or the
  request landed), which is this device's too: the request is sent again on the server's counter. Any other draft, a later waiting
  version's text included, is another device's: no queued text is written over it, and every waiting version is held
  (`conflict`). A head moved elsewhere is no conflict: the version request is sent again on the server's head. Versions
  already created stay;
- a version request is kept on its version before it leaves, so a snapshot taken at any moment sends it again as it was.
  A run hands back the last draft and head it was answered (`confirmed`), also when it then fails, and another device's
  draft separately (`server`) on a conflict;
- a version refused for good is held (`refused`) and the next one goes on; a deleted document holds every waiting
  version (`deleted`). A held version keeps its text and name until `discard`;
- the same text queued twice in a row is one version, as long as its requests have not left: the last name given wins,
  a blank name keeps the earlier one. A text that already is the head creates nothing, and its name is ignored.

What the caller must do: pass the draft and head it last confirmed to `run`, save no draft while a run is in flight, then
save the latest text as the draft from `result.confirmed`. The queue only lives in memory for now, and it retries
nothing by itself: the caller runs it again when the server is back.

### Run by the machine

Given `versions: { queue, head }`, the machine is that caller:

- a run is the machine's one write: while versions wait, its next write runs the queue from its base and head, and the
  local text is saved after it, on what the run confirmed. Nothing else is sent during a run; text typed meanwhile goes
  right after. A version queued with nothing else to save schedules a write as an edit does, and a failed run is
  retried with the usual backoff;
- the state carries `versions: { waiting, head }` (absent without a queue): the number of versions waiting, and the
  head revision the last run confirmed, which moves when a version is created. While a version waits, the status is
  never `saved` and a `flush` does not settle as `saved`. A `flush` waits for the run in flight, then settles on its
  outcome (`failed`, `conflict`, or `rejected` for a deleted document), or else on what follows: the save of the latest
  text (`saved`, `failed`, `conflict`, `rejected`), or `rejected` at once when the local text is a refused one;
- whatever the outcome, the draft and head a run confirmed become the base and head first. `conflict`: the queue has
  held its versions and the local text stays; the machine then judges the newest draft it knows, that one or a newer one
  read during the run, as it judges any read: holding a text of this machine, it is the base; otherwise the machine is
  in conflict with it, shown over an old refusal of the local text. `deleted`: rejected for good. A version refused for
  good is held by the queue and the saves go on; a refused local text does not stop the versions (but see the limits);
- a conflict met by the machine's own save or by a draft given to `refresh`, and a deleted document met by its own save,
  hold every waiting version (`holdAll`) as the machine stops, so before `resolve` can be called, and a version queued
  while it is stopped is held as soon as the machine hears of it (at the latest, at its next entry point). A read that finds the document gone cannot reach the machine: `refresh` only takes a
  draft;
- a text whose write may have landed: after the machine's own draft save failed, it saves the draft again before it
  runs the queue, which would take that text for another device's. After a failed run, the first waiting version's text is the one whose write may have landed: a read or a 409 that brings it
  back is this machine's, not a conflict;
- every entry point (`edit`, `flush`, `resolve`, `refresh`, `getSnapshot`, `dispose`) first brings the machine up to date with the
  queue, so a listener of the queue called before the machine's own reads no stale state and cannot clear a conflict
  before the version just queued in it is held.

Known limits: the head is only learned from the runs (a version made otherwise can cost the next run one `stale`
answer, unless the version request is a keyed replay or the draft already is the head); the machine still remembers
one such unknown text, the last; when its own draft save's outcome is unknown and the local text is a refused one,
never sent again, the versions wait (shown, never `saved`) until the writer changes that text, whose save settles the
unknown outcome first; a version whose request landed but whose answer was lost
is held like the others when the machine then stops on another device's draft, so it can be in the history and held.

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
