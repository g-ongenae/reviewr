import { ApiError, isDocumentNotFound } from '@reviewr/shared';

/**
 * A 404 or a 410 without the API's `document_not_found` code: a proxy, an unknown route, an API too old to send the
 * code. It says nothing of the document, only that the server did not answer as itself: the request is sent again
 * later, as when the server is unreachable, and the document is never taken for deleted. Only `isDocumentNotFound`
 * says a document was deleted.
 */
export const isUncodedNotFound = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 404 || error.status === 410) && !isDocumentNotFound(error);
