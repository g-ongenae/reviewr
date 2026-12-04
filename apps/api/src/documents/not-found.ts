import { GoneException, HttpStatus, NotFoundException } from '@nestjs/common';
import type { DocumentNotFoundBody } from '@reviewr/shared';

/**
 * 404 of a document that does not exist. The `code` tells it from a 404 that is not about the document (an unknown
 * route, a proxy), which a client must not take for a deletion.
 */
export const documentNotFound = (id: string): NotFoundException =>
  new NotFoundException({
    statusCode: HttpStatus.NOT_FOUND,
    error: 'Not Found',
    code: 'document_not_found',
    message: `Document ${id} not found`,
  } satisfies DocumentNotFoundBody);

/**
 * 410 of a creation sent again once its document was deleted. Same `code` as the 404: to a client, both say that
 * the document does not exist; the status says why.
 */
export const documentDeleted = (id: string): GoneException =>
  new GoneException({
    statusCode: HttpStatus.GONE,
    error: 'Gone',
    code: 'document_not_found',
    message: `Document ${id} was deleted`,
  } satisfies DocumentNotFoundBody);

/**
 * 404 of a missing revision of a document that exists (callers check the document first). No code: it says nothing of
 * the document, and revisions are only ever deleted with their document, so only a client asking for a number it was
 * never given gets it.
 */
export const revisionNotFound = (documentId: string, revision: number): NotFoundException =>
  new NotFoundException(`Revision ${revision} of document ${documentId} not found`);
