import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { CreateDraftDocumentInput, Document, DocumentNotFoundBody } from '@reviewr/shared';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureApp } from '../src/app.js';
import { AppModule } from '../src/app.module.js';
import { databaseToken, migrationsFolder } from '../src/database/database.js';
import * as schema from '../src/database/schema.js';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** A request: method, path and body. */
type Route = [Method, string, object?];

/** Every route of a document, with a body its validation accepts. */
const routes = (id: string): Route[] => [
  ['GET', `/documents/${id}`],
  ['PUT', `/documents/${id}/draft`, { content: 'texte', draftVersion: 1 }],
  ['POST', `/documents/${id}/revisions`, { draftVersion: 1, baseRevision: 1 }],
  ['POST', `/documents/${id}/revisions`, { draftVersion: 1, baseRevision: 1, idempotencyKey: randomUUID() }],
  ['PATCH', `/documents/${id}`, { title: 'Titre' }],
  ['PATCH', `/documents/${id}/revisions/1`, { name: 'Nom' }],
  ['DELETE', `/documents/${id}`],
  ['DELETE', `/documents/${id}?revision=1&draftVersion=1`],
  ['GET', `/documents/${id}/revisions`],
  ['GET', `/documents/${id}/revisions/1`],
  ['PUT', `/documents/${id}`, { title: 'Titre', content: 'texte', baseRevision: 1 }],
];

/**
 * End-to-end tests of the "not found" of a document: every answer meaning that the document does not exist carries
 * the code `document_not_found`, so a client can tell it from a 404 that is not about the document.
 */
describe('Document not found', () => {
  let app: NestFastifyApplication;
  let pglite: PGlite;

  const call = async (method: Method, url: string, payload?: object) => {
    const response = await app.inject({ method, url, payload });

    return { status: response.statusCode, body: response.body.length > 0 ? (response.json() as unknown) : undefined };
  };

  const create = async (): Promise<Document> =>
    (await call('POST', '/documents', { title: 'Chapitre', content: 'matin' })).body as Document;

  const notFound = (id: string): DocumentNotFoundBody => ({
    statusCode: 404,
    error: 'Not Found',
    code: 'document_not_found',
    message: `Document ${id} not found`,
  });

  /** A 404 that is not about the document: any body, without the code. */
  const expectUncoded404 = (answer: { status: number; body: unknown }): void => {
    expect(answer.status).toBe(404);
    expect(answer.body).not.toHaveProperty('code');
  };

  beforeAll(async () => {
    pglite = new PGlite();
    const db: PgliteDatabase<typeof schema> = drizzle(pglite, { schema });
    await migrate(db, { migrationsFolder });

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(databaseToken)
      .useValue(db)
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    configureApp(app, { corsOrigin: true });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
    await pglite.close();
  });

  it.each(routes(':id').map(([method, path], index: number) => [`${method} ${path}`, index] as const))(
    'answers 404 document_not_found to %s for a document that never existed or was deleted',
    async (_route: string, index: number) => {
      const deleted: Document = await create();
      expect((await call('DELETE', `/documents/${deleted.id}`)).status).toBe(204);

      for (const id of [randomUUID(), deleted.id]) {
        const [method, path, payload]: Route = routes(id)[index] ?? ['GET', '/'];
        expect(await call(method, path, payload)).toEqual({ status: 404, body: notFound(id) });
      }
    },
  );

  it('answers 410 document_not_found to a creation sent again once its document was deleted', async () => {
    const input: CreateDraftDocumentInput = { id: randomUUID(), title: 'Supprimé', content: 'a', draftOnly: true };
    await call('POST', '/documents', input);
    await call('DELETE', `/documents/${input.id}`);
    const gone = {
      statusCode: 410,
      error: 'Gone',
      code: 'document_not_found',
      message: `Document ${input.id} was deleted`,
    };

    expect(await call('POST', '/documents', input)).toEqual({ status: 410, body: gone });

    // The same for an id the server chose.
    const chosen: Document = await create();
    await call('DELETE', `/documents/${chosen.id}`);
    expect(await call('POST', '/documents', { ...input, id: chosen.id })).toEqual({
      status: 410,
      body: { ...gone, message: `Document ${chosen.id} was deleted` },
    });
  });

  it('answers a 404 without the code for a missing revision of a document that exists', async () => {
    const doc: Document = await create();

    expectUncoded404(await call('GET', `/documents/${doc.id}/revisions/2`));
    expectUncoded404(await call('PATCH', `/documents/${doc.id}/revisions/2`, { name: 'Nom' }));
    expectUncoded404(await call('GET', `/documents/${doc.id}/revisions/0`));
  });

  it('answers a 404 without the code for an unknown route', async () => {
    const doc: Document = await create();

    expectUncoded404(await call('GET', `/documents/${doc.id}/unknown`));
    expectUncoded404(await call('GET', `/documents/${randomUUID()}/unknown`));
    expectUncoded404(await call('GET', '/unknown'));
  });

  it('leaves the 409 and 422 answers as they were', async () => {
    const doc: Document = await create();
    await call('PUT', `/documents/${doc.id}/draft`, { content: 'matin, suite', draftVersion: 1 });

    const conflict = await call('PUT', `/documents/${doc.id}/draft`, { content: 'autre', draftVersion: 1 });
    expect(conflict).toEqual({
      status: 409,
      body: {
        statusCode: 409,
        error: 'Conflict',
        code: 'draft_conflict',
        message: 'Draft was modified elsewhere: it is at version 2, the edit is based on version 1',
        draft: { content: 'matin, suite', draftVersion: 2, baseRevision: 1 },
      },
    });
    expect(await call('POST', '/documents', { id: doc.id, content: 'autre', draftOnly: true })).toEqual({
      status: 422,
      body: { statusCode: 422, error: 'Unprocessable Entity', message: `Document ${doc.id} already exists` },
    });
  });
});
