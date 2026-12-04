# reviewr — plan to v1

How we get from today's code to the v1 of the [roadmap](VISION.md#roadmap). The target design is in [ARCHITECTURE.md](ARCHITECTURE.md). This plan was reviewed by five independent critics. The decisions they changed are listed at the end.

## Where we are

- API (NestJS + Drizzle + PostgreSQL, PGlite in tests): `documents` + `revisions`. Every save is a revision. Title is required. Optimistic locking with `baseRevision`. No authentication, no owner. CORS allows no `PATCH`.
- Web (React + TanStack Query): document list, textarea editor, revision history, foldable sidebar. Home page: a blank-page `Composer` that creates a document only on Save (reload loses the text).
- Mobile (Expo): list, edit, history. Saves through `PUT /documents/:id`; "restore" immediately creates a revision (web restores into the editor instead).
- No CI. `docker-compose.yml` only runs PostgreSQL.
- None of: drafts, markup, rules, analysis, review, i18n.

## v1 definition of done

The author writes in French every day in reviewr, on their own deployed instance:
blank page → autosaved draft → named version; front matter and scopes; `sentence-length` and `repetition` with goals, shown in the editor; default and focus review with approve/flag/note. English UI, strings ready for translation. No sign-in (single user behind a private access boundary).

## Principles for the work

- **Dogfood first, then measure against real use.** The author writes in a deployed instance from the first milestone. Each later milestone is a thin vertical slice that changes what they see while writing.
- **Pure packages, tested by fixtures.** `markup` and `rules` are pure TypeScript with golden-file tests, written in step with the UI that consumes them, not months ahead of it.
- **Build tables when a feature uses them.** No table or column for v3 features (branches, merges) in v1. Linear history needs no `refs` or `merge_parent_id`; the move to commits is a mechanical mapping done when branches arrive.
- **Web first.** Mobile is maintained (drafts and versions keep working) but gets no markup, rules or review in v1.
- **Losing text is the one unacceptable bug.** Every milestone touching storage ships with tested backups and a restore rehearsal.

## Milestones

Each step is small enough to merge and use on its own.

### M0 — Use it today

- **Where it runs**: the author's home server, reachable only through Tailscale (already in place). No port is exposed outside the tailnet. Postgres is not published, has real credentials and a restart policy. (low priority, delayed, as it currently run)
- `docker-compose.yml` runs API + web + Postgres. (low priority, delayed)
- Backups: hourly `pg_dump` copied off the host, plus a plain-text export (each document's content as `.md` in a git repository). Restore tested once. (low priority, delayed)
- CI (GitHub Actions): build, typecheck, lint, test. (done)
- Quick win: a writing stats panel, shown or hidden from the toolbar: words and characters in the document, and written today (net words, characters written and deleted), measured against the last version saved before midnight. (done)

Done: the author writes on the deployed instance, from the browser and the phone.

### M1 — Drafts and named versions

Small changes on the existing schema, not the commit model:

- `documents`: `draft_content`, `draft_version` (a counter for conflict detection), `draft_base_revision`. `revisions` gets an optional `name` (the version label, separate from the document title). The migration is tested on a populated old database. (done)
- `documents`: `title` nullable, with the shared type and its display helper ("Untitled — 30 Oct", from `created_at`), used by the web and mobile apps. `revisions.title` is nullable too, and a blank title is stored as `NULL`. (done)
- `PUT /documents/:id/draft` `{ content, draftVersion }`: autosave, no revision; 409 on a stale `draftVersion`.
  - the endpoint, `Document.draft` on documents and `ReviewrClient.saveDraft` (done); a save whose text is already the stored draft is answered as saved on an older `draftVersion`, so a retry after a lost response does not conflict with itself, and moves only the counter on the current one (see the request time limit, below);
  - the 409 bodies carry a `code` (`draft_conflict` with the server's draft, `stale_revision` with the revision), read with `conflictOf` from the shared package (done);
  - the old `PUT /documents/:id` no longer overwrites an autosaved draft: it first keeps that draft as a revision, then answers 409, so builds that only know revisions see "changed elsewhere" (done);
  - the row lock tested on a real PostgreSQL with concurrent connections, in the CI (done): `saveDraft`, `createRevision` and the old `PUT` wait for the row and decide on what was committed, and races between them lose no text and duplicate no revision (the other tests run on PGlite, which runs one transaction at a time);
  - later: make `Document.draft` required in the shared type, now that the web uses it; the same tests for the rename endpoints.
- `POST /documents/:id/revisions` `{ name?, draftVersion, baseRevision }`: snapshots the draft atomically; 409 if either the draft or the head moved. Saving a draft identical to the head is a no-op.
  - the endpoint, `ReviewrClient.createRevision` and the `name` listed on revisions (done); the same request sent twice after a lost response creates one revision only;
  - an optional idempotency key (done): with `idempotencyKey`, the same request sent again answers the revision that holds its text (`savedRevision`), whatever happened to the draft and the head since, and creates nothing; the same key with a different request is refused (422); without a key the endpoint is unchanged, for the builds already installed; the web sends a key from "Save version" (done): a request whose answer was lost is sent again as it was when the writer saves the same text under the same name again, so the version that already exists is the answer, and no conflict is shown for what another device did meanwhile; that request is kept in memory only, and nothing is sent again without a click; the phone sends one too (done), by the same rule, and its "Before restore" version takes a key as well; later: the web's "Before restore" version and the versions a reconciliation keeps still carry no key; the rule is written once in each app;
  - a document without a revision yet (done): the base is `null` or 0, the first version is revision 1, and an empty draft is a no-op; later: decide whether a title changed alone can be saved as a version, since a draft identical to the head is a no-op.
- `PATCH /documents/:id` (title) and `PATCH /documents/:id/revisions/:n` (version name). Add `PATCH` to CORS.
  - the two endpoints, `ReviewrClient.renameDocument` and `nameRevision`, and `PATCH` in CORS (done); a rename creates no revision, the last one wins, and the next version saved from the draft takes the new title; the web history panel shows the version names and lets the writer name, rename and clear them (done);
  - the web editor renames through `PATCH`, soon after the writer stops typing and when the title field loses focus (done), and so does the mobile editor (done). The old `PUT /documents/:id` always carries a title and applies it, so it puts an old title back when an app loaded the document before a rename: the web and mobile apps no longer call it, and the limit stays for builds already installed.
- `POST /documents` accepts an empty draft and creates no revision: a document can exist with only a draft.
  - `draftOnly` creates the document at revision 0 with its text in the draft, and every endpoint handles such a document (done); `POST /documents { title, content }` still creates revision 1 for the builds already installed, and their old `PUT` keeps a draft they never saw as revision 1 before answering 409;
  - a creation can be sent again safely (done): the client chooses the document's id; the same creation answers the document as it is now, a different body is refused (422), and an id whose document was deleted is not created again (410);
  - the web's blank page uses it (done), and so does "New" on the phone (done, see Mobile); later: the outbox.
- Keep the current `PUT /documents/:id` working as "save draft + create revision" until the new mobile build ships. It keeps the draft columns equal to the saved content, and it never overwrites an autosaved draft that differs from the head: it keeps that draft as a revision first, then answers 409 (done).
- Shared types: structured 409 bodies (done: `draft_conflict` and `stale_revision`, read with `conflictOf`).

Web client — an autosave state machine, not just a debounce:

- one write in flight at a time; edits typed during a request are kept and sent next (done: the framework-free core in `apps/web/src/autosave`, with debounce, retry with backoff, `flush()` and a conflict state, tested with delayed and failed requests); the core is now the workspace package `@reviewr/autosave`, re-exported by the web app, so that the mobile app can use the same machine (done);
- wire the core into the editor and the Composer through `PUT /documents/:id/draft`, with a saved / saving / retrying status; tell permanent failures (a deleted document) apart from temporary ones:
  - the editor of an existing document (done): it opens on the draft and saves it as the writer types; a document left before its text was saved keeps being saved in the background; a deleted document stops the saves for good and a refused text (too large) waits for a change, both with the text left on screen; a newer draft read from the server while the writer has unsaved text is a conflict, never a silent replacement; "Save version" flushes the draft, then saves it as a version through `POST /documents/:id/revisions`, with an optional name; a draft moved elsewhere becomes a conflict, and a head moved elsewhere is retried on the new head;
  - a draft conflict shows a short banner in the editor, whose one action opens the reconciliation view in place of the text (done);
- the Composer creates the document on the first autosave with an idempotency key (retry-safe), and does not lose keystrokes typed while it is being created:
  - the blank page is the editor on a document that does not exist yet, and its first autosave creates it as a draft-only document under an id chosen by the client (done); the creation is sent again unchanged until it is answered, the text typed meanwhile is saved as a draft afterwards, and the text field is not rebuilt, so the caret, the selection and a composition in progress survive;
  - a creation refused for good keeps the text on screen and can be tried again under a new id (done);
  - a page typed while the server is unreachable, or closed before its creation is answered, is kept on the device and comes back after a reload (done, see the local buffer); later: a title typed on a page with no text is not saved until some text is typed;
- local buffer in IndexedDB, restored after a crash or a failed request; it also keeps the base (server draft and `draftVersion` the edits started from):
  - the storage module `apps/web/src/autosave/localBuffer.ts`: writes land in call order, a delete can be conditional on the confirmed text, it never throws into the editor, and its schema is versioned for the outbox (done);
  - used from the editor (done): every edit of a document that exists is written with its base, deleted once the server confirmed that exact text, and restored on start and before the document is shown; if the server moved meanwhile, the usual conflict runs with the right base; when the buffer cannot keep the text, one notice says so, and nothing in memory is reloaded or discarded;
  - two tabs editing the same document (done): each tab writes its own entries and holds a lock while it lives; after a crash, the most recent copy becomes the local text and every other one stays listed, to copy or discard, until it is saved;
  - a page whose document does not exist yet is kept too (done): its entry carries the creation already sent, written before the creation is first sent, so a restore sends the same creation under the same id and never makes a second document; a restored page shows on the blank page;
  - later: the texts of an unfinished merge, the text of a document deleted elsewhere and the unsaved title of an existing document are still in memory only;
- offline mode: an unreachable server (network error, 502/503/504) shows a "Server unreachable" notification, never a blocking error; edits and versions go to an outbox and are sent on reconnect:
  - the notification, and the edits kept on the device and retried until the server is back (done, see the autosave and the local buffer);
  - a request that gets no answer at all ends too (done): the shared client gives up after 15 seconds, plus one second per 16 KiB sent (5 seconds for the health check), and fails as an unreachable server, so both apps show the notification, the autosave retries and later saves go out, and a button waiting for an answer is usable again. Found on a phone in airplane mode with the VPN's tunnel still up (2026-11-19): the request left, nothing came back, and nothing failed; a request given up may still be applied, then or later, and what is sent after it is safe for the text: a draft save of the stored text on the stored `draftVersion` now moves the counter on the server, so an earlier save still on its way is refused instead of replacing a text the writer went back to; "Save as a new document" for a recovered text has an id of its own and is sent again as it was; "Save version" and the version a restore keeps first, on a device whose draft counter is behind while the text is the same (the counter moved alone, or another device changed the text and came back to it), said that the text changed although it did not: the web now sends the version again on the server's counter, with a new key, when the conflict carries the very text being saved, at most three times, and any other text is the conflict as before (done; the phone's own change is listed under Mobile); later: the autosave remembers only the last text whose outcome is unknown, so after several requests given up in a row an earlier text of this device can come back as a conflict; an app closed before its retry is confirmed leaves the request it gave up free to land; a rename or a version label held by the server past the limit can put an older one back; a delete applied after it was given up says it could not delete; the extra time counts characters, not bytes, so a very long draft in a script of three bytes per character can time out on every try over a slow link;
  - "Save version" while the draft cannot be saved says that the version was not saved, and what to do next from the draft's state at that moment (done); nothing is queued yet, so the writer saves the version again once the server is back, and types its name again;
  - the queue of versions saved while unreachable. The idempotency key it needs on `POST /documents/:id/revisions` exists (see above), so that a version sent again after a lost answer is never created twice. A first queue without that key was tried and dropped (pull request #33, closed): replaying the queued texts through the draft endpoint has to guess what the server holds after every lost answer. In steps:
    - the core (done): `createVersionQueue` in `@reviewr/autosave`, framework-free and in memory. Each version is queued with the text and the name at the click, and takes its key then; a run creates them in order, one request at a time (the text saved as the draft, then that draft made a version); a temporary failure keeps them waiting, and a version request is kept before it leaves, so it is sent again as it was; only the text the run started from is written over, whatever its counter, since a draft holding it loses nothing of another device's, and a moved draft that holds the version's own text is this device's too: a draft holding any other text, a later waiting version's included, holds every waiting version; a version refused for good is held and the next one goes on; a deleted document holds them all; a held version leaves only by an explicit discard; the run hands back the draft counter and the head the server confirmed, also when it fails; a version request sent again is answered with the draft as it is now, and another device's draft there is a conflict;
    - the autosave machine runs the queue (done): `createAutosave` takes an optional queue with the head revision, and runs the queue as its one write, from the draft and head it last confirmed, before it saves the latest text on what the run confirmed; a version queued with nothing else to save is still sent, and a failed run is retried with the usual backoff; the state carries the number of versions waiting and the head, and is never "saved", nor is a flush, while a version waits; what a run confirmed becomes the machine's base and head even when it fails; another device's draft met by the run is the machine's conflict with the latest text kept, also over an old refusal of that text, unless that draft, or a newer one it read, holds a text of its own, which is then the base; a flush waits for the run and settles on its outcome or on the save of the latest text after it; a deleted document rejects it for good; a conflict the machine meets by its own save or a draft read, and a deleted document met by its own save, hold the waiting versions as the machine stops, before the writer can resolve (a read that finds the document gone does not reach the machine); every entry point of the machine, `dispose` included, first catches up with the queue, so a listener of the queue called before it cannot clear a conflict before a version queued in it is held; a draft save of its own whose outcome is unknown is settled before the queue runs, and after a failed run the first waiting version's text, whose draft save may have landed, is taken as this device's when a read brings it back. No app gives it a queue yet. Known limits: the head is learned only from the runs, so a version made otherwise can cost the next run one refused request (not a keyed replay, nor a draft that already is the head); the machine still remembers only the last text whose outcome is unknown; a version created whose answer was lost is held like the others when the machine then stops on another device's draft; when its own draft save's outcome is unknown and the local text is a refused one, the versions wait, shown and never "saved", until the writer changes that text (a re-save of the confirmed text was tried for this case and taken out: each review found a new defect in it);
    - next, in this order: the web editor sends "Save version" through the queue, with "N versions waiting for the server" and the held versions with "copy" and "discard" (the web's registry drops a machine once it is saved, so it must keep the entry while its queue holds versions, for instance a version refused for good followed by a saved draft, or the held versions vanish with it); then the queue kept in the local buffer; then the phone's use of the same queue;
- reconciliation view when both sides moved: three-way word merge of base, mine and theirs, non-overlapping changes applied, conflicts resolved by the writer (mine, theirs, both, edit), the losing side kept as a named version (see [ARCHITECTURE.md](ARCHITECTURE.md#offline-and-reconciliation)):
  - the merge itself: the pure `@reviewr/merge` package, where overlapping, adjacent and ambiguous changes (repeated text) are conflicts (done);
  - the view, built on the package: the standalone component in `apps/web/src/reconcile/` (done), with each change attributed to its side, conflicts resolved by mine, theirs, both or a hand edit ("keep both" opens the hand edit on the two texts joined as they are, so the writer adds the separator), nothing applied before the writer confirms, and a hand edit never dropped when the other side moves again;
  - the view opened from the editor on a draft conflict, its result saved against the server's `draftVersion` (done); if the server moves again or a request fails, the merge stops with the text on screen intact and the view takes the new text;
  - keep the local text as a named version before every reconciliation, not only for conflicts: a few ambiguous merges can still be silent (listed in `packages/merge/README.md`), in particular when one side changed more than about 1,000 words (done in the web editor: each side that the result would erase is kept as a version named after its side and the date, and a text in no revision is kept before anything overwrites it);
  - an unfinished merge is kept per document, outside the editor (done): it survives leaving the document, shows the merged text with "retry" and "dismiss" after a stop, and applies a result only when every text it was given is the result or is in a revision;
  - the view's model and the session are now the workspace package `@reviewr/reconcile`, re-exported by the web app, so that the mobile app reconciles with the same logic (done); later: its tests on Hermes, as for the two other packages;
  - recovery when a merge cannot be finished or the document is gone (done):
    - the texts an unfinished merge still holds, in no revision and not on screen, are listed in the editor, each with "copy" and an explicit "discard";
    - a document deleted elsewhere: while this tab holds text for it (unsaved text, a merged text, texts of a merge), the page lists each text with "copy" and "save as a new document" instead of "not found", and only an explicit "discard" leaves that state;
    - later: these texts are in memory only until the local buffer keeps them; an unsaved title is not offered;
    - a delete carries what it saw (done, decided against recoverable deletions): `DELETE /documents/:id` takes the head revision and the `draftVersion` the screen showed, and answers 409 `document_changed`, deleting nothing, when either moved since; without them it deletes as before, for the builds already installed. Both apps send exactly the pair the screen showed when the confirmation opened, with no save and no read in between; they do not ask at all while the text is not saved, in a conflict, or while a version, a merge or a restore runs; and a refused delete says so and reads the document again. So a delete made from a stale view no longer destroys text saved since on another device;
    - later, if it is ever seen: text typed in a second editor of the same document while its delete is being answered goes with the document, as before; a delete whose answer is lost is reported only as an unreachable server;
    - still true: a text that was saved and whose editor was left is no longer held by the tab, so if the document is then deleted elsewhere (on purpose, from a view that was up to date) the tab shows "not found";
  - later: "keep all mine / all theirs" for texts with many conflicts;
  - the package's tests run on a real Hermes runtime in the CI (done): the same cases as on Node, from source and from bytecode, on the Hermes version of the mobile app's React Native; the tests of `@reviewr/autosave` run there too, asynchronous tests and fake timers included (done); later: a run on a real phone, of the bundle Metro builds (on Linux, Hermes uses ICU where Android and iOS use the platform's libraries, and the tests turn on Hermes' own block scoping where Metro's Babel preset rewrites `let` and `const` first);
- flush before "Save version", navigation, `beforeunload` and tab hide (done for every document with unsaved text, including one already left; closing the page can still cut the last request short: the local buffer then brings the text back at the next start on this device);
- a read answered late never puts an older draft, revision or title back in the web's cache as if it were saved (done): every write of a document to the cache goes through one rule, the same as the mobile app's (see below), so a document reopened during a slow read opens on the text just saved, and a document read again after it was deleted and created again under the same id is a new one; the server now reserves document ids after deletion, including server-chosen ids and ids of documents present when the migration ran (done). Server-chosen ids for documents deleted before the migration can still be reused by a hand-made request, so the client-side protection remains partial for those ids; later: the rename and the restore still cancel a read in flight, which the rule no longer needs;
- tests with delayed responses, failed requests, typing during creation, and offline edits reconciled against a moved server draft.

Mobile — the same behaviour as the web, on the same packages; the phone is where offline writing happens most:

- the editor on the draft and revision endpoints (done): it opens on the draft and autosaves it through `@reviewr/autosave`, "Save version" saves the draft as a version, the title goes through `PATCH`, and a deleted document or a refused text stays on screen; the app no longer calls the old `PUT /documents/:id`. The logic is tested with Vitest and the bundle is built by Metro; used on a phone in Expo Go since 2026-11-18;
- a draft conflict (done): "Keep mine" keeps the other device's text as a named version through `@reviewr/reconcile`, then saves the local text; the other device's text and the texts a stopped "Keep mine" holds are shown under the notice, to copy or discard;
  - the merge screen (done, #51): "Merge", beside "Keep mine", opens the merge of the base, the phone's text and the other device's text, drawn from the model of `@reviewr/reconcile` as the web's view is: the changes that don't overlap applied and attributed to their side, each conflict marked in the text and followed by its choices (this device, the other device, both, or a hand edit), in place of the title and the text so that they cannot change under it. Confirm keeps both texts as named versions, then saves the merged text; a newer text of the other device is merged again, keeping what the writer chose, and a confirmation that stops keeps the merged text with "Retry" and "Discard";
  - after review (done): while a merged text waits, the choices and the hand edits are read-only, since "Retry" sends that text, and the reason it stopped is said on its card only: no notice shows above an open merge screen, an earlier "Save version" error is cleared when "Merge" is tapped, and the footer does not repeat the card; a stopped "Keep mine" and a stopped merge are told apart by the action that ran, not by comparing texts. Each conflict's card is keyed by its passage, so within a paragraph a recompute never hands a card and its focused field to another passage. The merge shows what both devices deleted and the blank lines beyond the one between two paragraphs; this device's deletions are underlined too, "Keep both", "Edit by hand" and the notice's buttons tell screen readers their role and state, and the notice's buttons are 44 points high;
  - later: the merge ends before the merged draft is saved: the screen closes while that last save is out, and a 409 then makes the merged text the local side of a new conflict, with no "Retry" or "Discard" (the text is not lost); a newer read whose text equals the phone's leaves the old text of the other device in the comparison; "Keep my earlier choice" on a passage changed again keeps the choice, not the text the writer saw when choosing, and a recompute that changes only prose outside the conflicts, or only makes an orphan, shows no "changed" banner (these three are in the shared packages); the web's "Retry" can still send a merged text while a hand edit typed after the stop is lost; the merge's choices and a waiting merged text are in memory only; "keep all mine / all theirs"; the preview is not yet exactly what Confirm saves (Confirm saves the right text): next to a conflict, one line break and a blank line are drawn the same, a single leading or trailing line break is not shown, and Windows line ends take another path; when a recompute moves a passage into another paragraph its card is mounted again, so a focused field loses the focus (the hand edit is kept), and a card that follows its passage was not seen on a phone; deleted text has no spoken attribution, and the other device's deletions and the shared ones differ by tint alone; to check on a phone: a text event or an input-method commit that arrives after Confirm has taken the merged text can still change the hand edit in memory while "Retry" sends the earlier text;
  - later, as a step of its own: a document deleted elsewhere while the phone holds texts for it. Today the editor says so once a save is refused and keeps the text in the field, but the texts a "Keep mine" or a merge had kept as versions went with the document and are no longer listed, and nothing else is offered. A first attempt inside the merge screen's fixes was taken out (pull request #53): the reviews found that it needs, together: every text the phone holds listed, kept or not, and a hand edit of an open merge screen with them; the editor told as soon as a read or a request learns it; a deletion ordered against the answers still on their way (a read older than the deletion must not undo it, a late acknowledgement must not delete the phone's copy or let the entry be dropped, the last save of a merge must not be the first to learn it after the session forgot its source texts); a "not found" that is not the document's (a proxy, an unknown route) told apart, in the same way by the autosave's permanent refusal; "Restore", "Save version", "Keep mine" and "Merge" refused, also from the History opened without the editor; a name lookup after "Save version" that finds the document gone telling the editor too, since today the status can still say "Saved · revision N"; and a discarded text never coming back;
- restore goes into the editor (done), and the text it replaces is first kept as a version named "Before restore" when it is in no version; the web's restore follows the same rule (done), and restores nothing when that version cannot be made; later: a title renamed since the last version, with the text unchanged, is in no version and a restore still replaces it (see the title changed alone, above);
- a read answered late never puts an older draft, revision or title back as if it were saved (done); later: the phone remembers what it saw of a document by its id alone, where the web also uses its creation date, so a document deleted and created again under the same id (very unlikely) could open on the deleted text;
- a new document is a draft-only document (done): "New" creates it at revision 0 under an id the phone chooses (a UUID from `expo-crypto`), so a document written on the phone no longer starts with an empty version; a creation whose answer was lost keeps its id, and the next tap opens that one document instead of making a second; the history of a document with no version says so instead of staying blank; later: "New" still needs the server (a blank page kept on the phone until its first text is saved, as on the web, and creations made offline); the kept id is in memory only, so after the app is killed an empty document can be left in the list;
- "Save version" and the "Before restore" version when only the draft counter moved (done): as on the web, when the conflict carries the very text being saved, the phone sends the version again on the server's counter, with a new key, within the three tries it already had for a head moved elsewhere; any other text is the conflict as before;
- naming a version and the version names in the history (done): the chevron beside "Save version" opens an optional name field, kept after a failed save and cleared after a saved one; when the phone cannot confirm that the saved version took the name, the name stays in the field and the writer is told to check it in the History; the history shows each version's name, "Before restore" and the names "Keep mine" gives included, and lets the writer name, rename and clear it; a failed rename keeps the label and what was typed, and the history keeps its preview and "Restore" when a background refresh fails; the phone checks the name on the revision that holds the text sent (`savedRevision`), not on the head, which after a request sent again may be a later version made elsewhere (done): a version that took the name closes the field; a draft that already was the head saves nothing and ignores the name, so the name is confirmed only when that version already carried it; nothing saved (`savedRevision` null) is never a name taken; an answer without `savedRevision` (a request without a key) is read on its head; later: renames made offline (the outbox);
- the same look as the web:
  - the buttons (done): History, Delete and Save version are icon buttons in the editor's header, with the web's drawings and order, and "Delete" is no longer under the text; "New" and "Restore into editor" are filled buttons with a label, as on the web. Tried on a phone before merging (2026-11-18);
  - the writing stats (done): the web's panel, shown or hidden from a toolbar icon, in place of the number of words that was always shown; the choice is remembered on the phone. The counting is now in `@reviewr/merge` and the choice of what "today" and "last revision" are measured against in `@reviewr/shared`, used by both apps. Tried on a phone before merging (2026-11-18);
- local buffer and offline outbox (SQLite):
  - the storage module `apps/mobile/src/lib/localBuffer.ts` on `expo-sqlite` (done): each document's local text with its base, writes in call order, a delete conditional on the confirmed text, nothing thrown into the editor, and a versioned schema that leaves a database written by a newer build untouched; tested with real SQL on Node, a writer killed in the middle of a write included;
  - used from the editor (done): every edit of a document is written with its base, one write at a time, and deleted only once the server confirmed that exact text; the buffer is read once when the app starts, and a kept text is decided when its document is read, before it is shown: dropped when the server holds it, otherwise it comes back as the local text on its base, saved if the server did not move and a conflict if it did; this build only ever deletes a row it wrote or took over, so a copy it cannot read is left alone; when the phone cannot confirm a copy, one notice says so and nothing in memory is discarded; a buffer that cannot be read at start is not written for that run. So a text typed while the server is unreachable survives the app being killed. Tested on real SQL on Node, and tried on a phone in Expo Go before merging (2026-11-19);
  - known limits: if the app is killed before the write that follows the last edit has landed, the buffer holds the edit before it, so an undo made in that instant comes back undone at the next start and is saved; while the phone's storage keeps failing, the clean-up of a row is tried again every 30 seconds for as long as the app runs;
  - later: a kept text waits in the buffer until its document is opened (nothing saves it in the background); the kept text of a document deleted elsewhere stays in the buffer and is not shown (no recovery screen on the phone yet); the texts a stopped "Keep mine" holds and an unsaved title are in memory only; documents that do not exist on the server yet;
  - later: the outbox (versions, creations and renames made offline);
- later: share with the web what each app now has of its own (reading a failed save, the "Save version" loop, the rule against late reads).

Done: e2e tests for draft conflicts, version creation and the migration on a populated old database; merge fixtures (French prose, overlapping and adjacent edits, deletions on one side); a day written offline on the phone reconciles with edits made on the web.

### M2 — First ruler: sentences and one rule

The thinnest slice from text to feedback:

- `@reviewr/markup` v0: Markdown (remark) → prose segments with a **source map** (UTF-16, half-open offsets; prose is not a contiguous slice of the source once markup, escapes and emphasis are removed). Code, HTML, headings and URLs are excluded from prose.
- Sentence segmentation: `Intl.Segmenter` plus a French post-pass (no break inside `« … »`, closing `»` and dialogue dashes attached, abbreviations like `M.`, `Mme`, `p. ex.`, `c.-à-d.`, ellipsis followed by a lowercase letter continues the sentence, U+00A0/U+202F as spaces). Per-language data, French first.
- One tokenizer for every rule: `’` → `'`, hyphenated compounds are one word, case-insensitive, accent-sensitive.
- `sentence-length` as a display-only rule.
- Web editor moves to CodeMirror 6 (still plain text). Sentence lengths shown as decorations and in a side panel.
- An analysis identity is versioned from the start: parser, segmenter, locale and rule versions.
- Tests: golden fixtures (French typography, CRLF, emoji, links, entities), source-map property tests, segmentation fixtures run on Chromium, Firefox and WebKit, and a performance budget on a 100k-word text (decides whether a Web Worker is needed).

Done: the author sees sentence lengths on their real French texts. Then two weeks of use before M3; note what is missing.

### M3 — Goals and repetition

Write the goal spec first (half a page in ARCHITECTURE), then code:

- **Per unit vs per scope.** A bare `range`, `exactly` or comparison applies to every unit and gives one finding per unit that misses it. `mean`, `median` and `stddev` apply to the scope.
- **`min` and `max` are directional.** They show the value and never pass or fail.
- **Small samples.** 0 units: "no text". `stddev` needs at least 3 units (sample stddev); below the minimum the result is "insufficient", with no warning.
- **Rules declare how they aggregate** (`sum` for counts, `mean` for lengths), so the shared evaluator knows which number a scope-level goal reads. Options are validated; invalid options are a front-matter diagnostic.
- `repetition`: same word within a window of N words (configurable), minimum word length, built-in `fr` and `en` stop-word lists (without them the rule flags `de`, `la`, `que` everywhere). The v1 rules need no language data beyond these lists; they are not equally meaningful in every language.
- Front matter: `lang` and global `rules`. Front matter exists only if line 1 is `---` and a closing `---` exists; otherwise it is body text with a diagnostic. Invalid YAML never blocks parsing of the body.

Done: the author sets goals in front matter and sees them evaluated.

### M4 — Scopes

- Block scopes (`@@@name`, bare `@@@`) and inline scopes (`@name: text`, `@name:` + next line). Markers are recognised only at column 0 of top-level paragraphs, never inside code, HTML, quotes or lists. `@name:` needs a name matching `[A-Za-z][\w-]*` followed by a space or end of line; anything else (`@alex`, `@alex:bonjour`) is text. `\@` is the escape.
- Scope resolution: global → `extends` (recursive, ordered) → own rules, `global: false`, `off`; each resolved rule carries its origin. Diagnostics: unknown scope, cycle, more than one `default`, `default` outside the front matter.
- Aggregation across all passages of a scope; repetition counts only the tokens of the scope it evaluates. A sentence belongs to the scope of its first character.
- Side panel grouped by scope, with the resolved rules and their origin. Markup highlighted in the editor. Preview tab with the markup stripped.
- **Spans** (`[text]{@scope lang=de}`) last, as a micromark extension: a span only when `{` follows `]` directly and `]` closes no link. If they prove hard, they move to v1.1 without blocking the release.

### M5 — Review (default and focus)

- **Review targets a version.** "Start review" saves a version first if the draft differs from the head (auto-named "Review — 30 Oct"), so the reviewed text is stable without asking the writer to do anything.
- `annotations` table and API (`approve`, `flag`, `note`): text-quote anchor + `sentence_hash` + the analysis identity of M2. Ambiguous matches (the same sentence twice) do not carry an approval forward; they need a new review.
- Default mode: the sentence in the centre, the surrounding lines, its scope and rule results. Focus mode: the sentence only. Keyboard first (j/k, a/f/n/e). Progress: "142/310 sentences approved in this version".
- "Edit inline" applies the change to the current draft, rebased by quote; if the sentence has changed in the draft since, the edit opens the editor at that place instead.
- Then: carrying approvals forward to later versions.

Done: the author reviews a full chapter in focus mode.

### M6 — v1 release

- UI strings extracted (i18n library on the web). Until then, the rule is: no strings built by concatenation in JSX.
- README, ARCHITECTURE and VISION updated; tag v1.

## Order and parallelism

M0 → M1 is serial (storage). M2's `markup` and segmentation work can start during M1. M3 and M4 depend on M2. M5 needs M2 (sentences) and versions from M1, not M3 or M4, so a stateless review page (sentences one by one, no annotations) can be shown as early as M2 if the author wants it.

## After v1

1. Commits, blobs and refs (mapping each revision to a commit), then branches, merges, prose diffs, blame (v3 per the roadmap).
2. Local target: API with persistent PGlite (production code is wired to `pg` today; spike it before promising it).
3. Lenses and the rich view (sentence-length first).
4. Mobile catches up (Hermes has no `Intl.Segmenter`: polyfill or server analysis).
5. Server analysis endpoint + cache, needed by the first heavy rule. `rules-fr`: syllables, vocabulary lists.
6. Projects, exports and data API, UI translations, plugin API, trunslutur as a review plugin.

## Risks

| Risk                                                       | Mitigation                                                                   |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Losing text (autosave, migration, deploy)                  | Client buffer, serialized writes, hourly off-host backups, restore rehearsal |
| Losing text in a bad reconciliation                        | Deterministic merge with fixtures; losing side always kept as a version      |
| Exposing an unauthenticated API                            | Tailscale only, from M0                                                      |
| `Intl.Segmenter` differs between engines, and gets updated | Cross-browser fixtures; analysis identity stored with every approval         |
| Markers or spans collide with Markdown                     | Markers only in top-level paragraphs; spans last and deferrable              |
| Offsets drift between Markdown, markup and the segmenter   | One source-map model with property tests                                     |
| Rules become noise in French                               | Stop-word lists and French segmentation fixtures from the start              |
| Tests on PGlite, production on PostgreSQL 18               | Run conflict and locking tests against real PostgreSQL in CI                 |

## Changes to the architecture this plan implies

- Linear history stays on `revisions` (with draft and version name) in v1; `blobs`, `commits` and `refs` arrive with branches. The migration note ("the current content becomes … `head_commit_id`") also needs fixing: the head points to the migrated latest commit.
- Parsing is Markdown-aware with a source map; retext/parse-latin is replaced by `Intl.Segmenter` plus per-language post-processing.
- Goals: per-unit vs per-scope, directional `min`/`max`, `aggregate` on rules. The `mom` example (`exactly: 1` "per sentence") becomes `{ mean: '=1' }` or stays per unit, by the new rule.
- Review always targets a version, created on demand.
- Lenses and the local target move to v2.

## Decisions

- Access: Tailscale only (already set up). A public URL with accounts waits for v3.
- Hosting: the author's home server (already running). Off-host backups matter all the more.
- History: v1 keeps linear `revisions`; `blobs`, `commits` and `refs` arrive with branches in v3.
