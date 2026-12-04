import type { HeldVersion, HoldReason } from '@reviewr/autosave';
import { useQueryClient } from '@tanstack/react-query';
import { discardVersion, useQueuedVersions } from '../autosave/useAutosave';
import { HeldText } from './TextRecovery';

/** What the status adds while versions wait for the server. */
export const waitingText = (count: number): string =>
  `${count} ${count === 1 ? 'version' : 'versions'} waiting for the server`;

/** How a held version is labelled: by its name when it has one. */
export const heldVersionLabel = (version: HeldVersion): string =>
  version.name === undefined || version.name.trim() === ''
    ? 'A version not saved'
    : `Version “${version.name}”, not saved`;

/** Why a version is held, in the writer's words. */
export const holdReasonText = (reason: HoldReason): string => {
  switch (reason) {
    case 'refused':
      return 'The server refused this version.';
    case 'conflict':
      return 'The text was changed on another device before this version could be saved.';
    case 'deleted':
      return 'The document was deleted before this version could be saved.';
  }
};

/** The writer discards a held version: it is the only copy of its text, so they confirm. */
export const confirmDiscardVersion = (): boolean =>
  window.confirm('Discard this version? Its text is removed from this device.');

/** The versions of the document `id` that will not be saved, in the editor: each to copy or discard. */
export const HeldVersions = ({ id }: { id: string }) => {
  const queryClient = useQueryClient();
  const { held } = useQueuedVersions(id);
  if (held.length === 0) return null;
  return (
    <div className="held-texts">
      <p>
        {held.length === 1
          ? 'This version could not be saved and is kept only on this device.'
          : 'These versions could not be saved and are kept only on this device.'}{' '}
        Copy what you need, then discard {held.length === 1 ? 'it' : 'them'}.
      </p>
      {held.map((version) => (
        <HeldText
          key={version.id}
          label={heldVersionLabel(version)}
          note={holdReasonText(version.reason)}
          text={version.text}
        >
          <button
            type="button"
            onClick={() => {
              if (confirmDiscardVersion()) discardVersion(queryClient, id, version.id);
            }}
          >
            Discard this version
          </button>
        </HeldText>
      ))}
    </div>
  );
};
