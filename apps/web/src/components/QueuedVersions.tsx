import type { HoldReason } from '@reviewr/autosave';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { discardVersion, useQueuedVersions } from '../autosave/useAutosave';
import { HeldText } from './TextRecovery';

/** What the status adds while versions wait for the server. */
export const waitingText = (count: number): string =>
  `${count} ${count === 1 ? 'version' : 'versions'} waiting for the server`;

/**
 * How versions listed together are labelled: by their name when they have one, and told apart by their place when two
 * would read the same (two unnamed versions, for instance).
 */
export const versionLabels = (versions: readonly { id: string; name?: string }[]): Map<string, string> => {
  const plain = (name?: string) => (name === undefined || name.trim() === '' ? 'Unnamed version' : `Version “${name}”`);
  const totals = new Map<string, number>();
  for (const { name } of versions) totals.set(plain(name), (totals.get(plain(name)) ?? 0) + 1);
  const seen = new Map<string, number>();
  return new Map(
    versions.map(({ id, name }) => {
      const label = plain(name);
      const total = totals.get(label) ?? 1;
      const place = (seen.get(label) ?? 0) + 1;
      seen.set(label, place);
      return [id, total === 1 ? label : `${label}, ${place} of ${total}`];
    }),
  );
};

/** The label `versionLabels` gave the version `id`. */
const heldVersionLabel = (labels: Map<string, string>, id: string): string => labels.get(id) ?? 'Unnamed version';

/** Why a version is held, in the writer's words. */
export const holdReasonText = (reason: HoldReason): string => {
  switch (reason) {
    case 'refused':
      return 'The server refused this version: it is not in the history.';
    case 'conflict':
      // Its request may have landed with its answer lost: the server then made it.
      return 'The text was changed on another device before this version was confirmed. It may already be in the history: look there before you discard it.';
    case 'deleted':
      // Created or not, the version went with the document's history.
      return 'The document was deleted with its history: this version is in no history now.';
  }
};

/** Said wherever versions are listed: the queue is in this tab's memory. */
export const tabOnlyText = (count: number): string =>
  count === 1
    ? 'It is kept only in this tab: a reload or a crash loses it.'
    : 'They are kept only in this tab: a reload or a crash loses them.';

/** The writer discards a held version: it may be the only copy of its text, so they confirm. */
export const confirmDiscardVersion = (): boolean =>
  window.confirm('Discard this version? Its text is removed from this tab.');

/**
 * The versions of the document `id` the queue holds, in the editor: the held ones, each to copy or discard, and the
 * text of the ones waiting for the server, to copy (the writer may have typed on since). After a discard, the focus goes
 * to the next version's "Copy", or to `fallbackFocus` once none is listed.
 */
export const HeldVersions = ({ id, fallbackFocus }: { id: string; fallbackFocus?: () => void }) => {
  const queryClient = useQueryClient();
  const { waiting, held } = useQueuedVersions(id);
  const box = useRef<HTMLDivElement>(null);
  /** The place of the version just discarded, until the focus moved. */
  const discarded = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (discarded.current === undefined) return;
    const place = discarded.current;
    discarded.current = undefined;
    // The "Copy" of the held version now at that place, or of the one before; else the list of the waiting ones.
    const copies = [
      ...(box.current?.querySelectorAll<HTMLButtonElement>(
        ':scope > .held-text > .held-text-actions > button:first-child',
      ) ?? []),
    ];
    const next = copies[Math.min(place, copies.length - 1)] ?? box.current?.querySelector('summary');
    if (next === undefined || next === null) fallbackFocus?.();
    else next.focus();
  });
  if (held.length === 0 && waiting.length === 0) return null;
  // Numbered together: a held and a waiting version can read the same.
  const labels = versionLabels([...held, ...waiting]);
  return (
    <div className="held-texts" ref={box}>
      {held.length > 0 && (
        <p>
          {held.length === 1
            ? 'This version was not confirmed by the server.'
            : 'These versions were not confirmed by the server.'}{' '}
          {tabOnlyText(held.length)} Copy what you need, then discard {held.length === 1 ? 'it' : 'them'}.
        </p>
      )}
      {held.map((version, place) => {
        const label = heldVersionLabel(labels, version.id);
        return (
          <HeldText key={version.id} label={label} note={holdReasonText(version.reason)} text={version.text} named>
            <button
              type="button"
              aria-label={`Discard this version: ${label}`}
              onClick={() => {
                if (!confirmDiscardVersion()) return;
                discarded.current = place;
                discardVersion(queryClient, id, version.id);
              }}
            >
              Discard this version
            </button>
          </HeldText>
        );
      })}
      {waiting.length > 0 && (
        <details className="waiting-versions">
          <summary>
            Show the {waiting.length === 1 ? 'version' : `${waiting.length} versions`} waiting for the server
          </summary>
          <p>
            {/* No promise of when: a refused text on screen can keep them waiting with the server up (see the README). */}
            {waiting.length === 1
              ? 'It is kept only in this tab until the server takes it: a reload or a crash loses it.'
              : 'They are kept only in this tab until the server takes them: a reload or a crash loses them.'}
          </p>
          {waiting.map((version) => (
            <HeldText key={version.id} label={heldVersionLabel(labels, version.id)} text={version.text} named />
          ))}
        </details>
      )}
    </div>
  );
};
