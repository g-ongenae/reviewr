import {
  ApiError,
  describeError,
  isDocumentNotFound,
  isServerUnreachable,
  ReachabilityTracker,
  ReviewrClient,
  withClientFeatures,
} from '@reviewr/shared';

// Announces that this app understands absent titles (`title: null`); see `withClientFeatures`.
export const api = new ReviewrClient(import.meta.env.VITE_API_URL ?? '/api', withClientFeatures());

/** Whether the API answered the last request; drives the "Server unreachable" notification. */
export const reachability = new ReachabilityTracker();

export const queryKeys = {
  health: ['health'] as const,
  documents: ['documents'] as const,
  document: (id: string) => ['documents', id] as const,
  revisions: (id: string) => ['documents', id, 'revisions'] as const,
  revision: (id: string, revision: number) => ['documents', id, 'revisions', revision] as const,
};

export const isConflict = (error: unknown): boolean => error instanceof ApiError && error.status === 409;

/**
 * A 404 or a 410 without the API's `document_not_found` code: a proxy, an unknown route, an API too old to send the
 * code. It says nothing of the document, only that the server did not answer as itself: the request is sent again
 * later, as when the server is unreachable, and the document is never taken for deleted. Only `isDocumentNotFound`
 * says a document was deleted. (A copy of the phone's `isUncodedNotFound`.)
 */
export const isUncodedNotFound = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 404 || error.status === 410) && !isDocumentNotFound(error);

/** What an uncoded 404 or 410 tells the writer: nothing about the document, nor a refusal. */
const notAnsweredMessage = 'The server did not answer for this document';

/** Message for a failed request of a document: `describeError`, except for an uncoded 404 or 410. */
export const describeFailure = (error: unknown): string =>
  isUncodedNotFound(error) ? notAnsweredMessage : describeError(error);

/**
 * Message to show next to what failed, or undefined when there is nothing to show there: no error, or the server
 * is unreachable, which the notification already says.
 */
export const inlineError = (error: unknown): string | undefined =>
  error === null || error === undefined || isServerUnreachable(error) ? undefined : describeError(error);

/** `inlineError` for a request of a document: an uncoded 404 or 410 is not a refusal (see `describeFailure`). */
export const inlineFailure = (error: unknown): string | undefined =>
  isUncodedNotFound(error) ? describeFailure(error) : inlineError(error);
