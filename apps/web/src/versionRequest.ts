import type { ConflictBody, DraftConflictBody } from '@reviewr/shared';

/**
 * Whether a version request refused as `conflict` can be sent again on the server's draft: the draft moved past
 * `draftVersion`, the counter the request was sent on, yet holds exactly `text`, the text the version is asked for.
 * Only the counter moved: a draft save of the same text elsewhere, a request of this device given up then applied, or
 * another device that changed the text and came back to it. Any other text is a real conflict, never saved over.
 *
 * The mobile app needs the same rule; it could live in `@reviewr/shared` later.
 */
export const sameTextMoved = (
  conflict: ConflictBody | undefined,
  text: string,
  draftVersion: number,
): conflict is DraftConflictBody =>
  conflict?.code === 'draft_conflict' && conflict.draft.content === text && conflict.draft.draftVersion > draftVersion;
