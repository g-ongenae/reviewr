import { ApiError, describeError, isDocumentNotFound, NetworkError } from '@reviewr/shared';
import { describe, expect, it } from 'vitest';
import { documentNotFound, FakeApi, uncodedNotFound } from './fakeApi';
import { isUncodedNotFound } from './notFound';

describe('isUncodedNotFound', () => {
  it('is a 404 or 410 without the API’s code: a proxy, an unknown route', () => {
    expect(isUncodedNotFound(uncodedNotFound.proxy())).toBe(true);
    expect(isUncodedNotFound(uncodedNotFound.unknownRoute())).toBe(true);
    expect(isUncodedNotFound(new ApiError(410, undefined))).toBe(true);
  });

  it('is not the API saying that the document does not exist, nor any other failure', () => {
    expect(isUncodedNotFound(documentNotFound(404, 'Document doc not found'))).toBe(false);
    expect(isUncodedNotFound(documentNotFound(410, 'Document doc was deleted'))).toBe(false);
    expect(isUncodedNotFound(new ApiError(422, { statusCode: 422, message: 'Refused' }))).toBe(false);
    expect(isUncodedNotFound(new ApiError(500, undefined))).toBe(false);
    expect(isUncodedNotFound(new NetworkError(new TypeError('offline')))).toBe(false);
  });
});

describe('the fake API', () => {
  it('answers a deleted document with the API’s code', async () => {
    const server = new FakeApi('text');
    server.gone = true;
    const error: unknown = await server.getDocument().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 404 });
    expect(isDocumentNotFound(error)).toBe(true);
  });

  it('answers a missing revision without the code, which the History shows as before', async () => {
    const server = new FakeApi('text');
    const error: unknown = await server.getRevision('doc', 2).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 404 });
    expect(isDocumentNotFound(error)).toBe(false);
    expect(describeError(error)).toBe('Revision 2 of document doc not found');
  });
});
