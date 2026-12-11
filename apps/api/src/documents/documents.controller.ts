import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import type {
  Document,
  DocumentDraft,
  DocumentSummary,
  Revision,
  RevisionSummary,
  SavedVersion,
} from '@reviewr/shared';
import { DocumentsService } from './documents.service.js';
import { CreateDocumentBodyDto } from './dto/create-document-body.dto.js';
import { CreateRevisionDto } from './dto/create-revision.dto.js';
import { DeleteDocumentQueryDto } from './dto/delete-document-query.dto.js';
import { NameRevisionDto } from './dto/name-revision.dto.js';
import { RenameDocumentDto } from './dto/rename-document.dto.js';
import { SaveDraftDto } from './dto/save-draft.dto.js';
import { UpdateDocumentDto } from './dto/update-document.dto.js';

/**
 * REST resource for the user's documents and their revision history.
 */
@Controller('documents')
export class DocumentsController {
  /**
   * @param documentsService - Documents business logic
   */
  constructor(private readonly documentsService: DocumentsService) {}

  /**
   * GET /documents
   */
  @Get()
  public async list(): Promise<DocumentSummary[]> {
    return this.documentsService.list();
  }

  /**
   * POST /documents: 201 with the document, also when the same creation (same `id` and body) is sent again.
   * @throws 410 The document created by this request was deleted.
   * @throws 422 The document ID is already in use for a different creation.
   */
  @Post()
  public async create(@Body() body: CreateDocumentBodyDto): Promise<Document> {
    return this.documentsService.create(body);
  }

  /**
   * GET /documents/:id
   * @throws 404 The document does not exist.
   */
  @Get(':id')
  public async get(@Param('id', ParseUUIDPipe) id: string): Promise<Document> {
    return this.documentsService.get(id);
  }

  /**
   * PUT /documents/:id
   * @throws 404 The document does not exist.
   * @throws 409 The document changed since the revision the client sent.
   */
  @Put(':id')
  public async update(@Param('id', ParseUUIDPipe) id: string, @Body() body: UpdateDocumentDto): Promise<Document> {
    return this.documentsService.update(id, body);
  }

  /**
   * PATCH /documents/:id: rename the document, without creating a revision.
   * @throws 404 The document does not exist.
   */
  @Patch(':id')
  public async rename(@Param('id', ParseUUIDPipe) id: string, @Body() body: RenameDocumentDto): Promise<Document> {
    return this.documentsService.rename(id, body);
  }

  /**
   * PUT /documents/:id/draft
   * @throws 404 The document does not exist.
   * @throws 409 The draft changed since the version the client sent.
   */
  @Put(':id/draft')
  public async saveDraft(@Param('id', ParseUUIDPipe) id: string, @Body() body: SaveDraftDto): Promise<DocumentDraft> {
    return this.documentsService.saveDraft(id, body);
  }

  /**
   * DELETE /documents/:id[?revision=&draftVersion=]: with what the client last saw, 409 `document_changed` if the
   * document moved since. The precondition travels in the query: a DELETE body has no defined meaning in HTTP.
   * @throws 400 Supply both precondition counters or omit both. Each counter must be in range.
   * @throws 404 The document does not exist.
   * @throws 409 The document changed since the client last saw it.
   */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  public async delete(@Param('id', ParseUUIDPipe) id: string, @Query() query: DeleteDocumentQueryDto): Promise<void> {
    const { revision, draftVersion } = query;
    await this.documentsService.delete(
      id,
      revision === undefined || draftVersion === undefined ? undefined : { revision, draftVersion },
    );
  }

  /**
   * GET /documents/:id/revisions
   * @throws 404 The document does not exist.
   */
  @Get(':id/revisions')
  public async listRevisions(@Param('id', ParseUUIDPipe) id: string): Promise<RevisionSummary[]> {
    return this.documentsService.listRevisions(id);
  }

  /**
   * POST /documents/:id/revisions: save the draft as a version. Answers 200 with the document, whether a
   * revision was created or the draft already was the head, so a retry gets the same answer as the first call.
   * With an `idempotencyKey`, also the revision saved (`savedRevision`), and the same request sent again answers it
   * whatever happened since; the key with another request is a 422.
   * @throws 404 The document does not exist.
   * @throws 409 The draft or head revision changed since the version the client sent.
   * @throws 422 The idempotency key was already used for a different request.
   */
  @Post(':id/revisions')
  @HttpCode(HttpStatus.OK)
  public async createRevision(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CreateRevisionDto,
  ): Promise<SavedVersion> {
    return this.documentsService.createRevision(id, body);
  }

  /**
   * GET /documents/:id/revisions/:revision
   * @throws 404 The document or revision does not exist.
   */
  @Get(':id/revisions/:revision')
  public async getRevision(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('revision', ParseIntPipe) revisionNumber: number,
  ): Promise<Revision> {
    return this.documentsService.getRevision(id, revisionNumber);
  }

  /**
   * PATCH /documents/:id/revisions/:revision: set or clear the label of a saved version.
   * @throws 404 The document or revision does not exist.
   */
  @Patch(':id/revisions/:revision')
  public async nameRevision(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('revision', ParseIntPipe) revisionNumber: number,
    @Body() body: NameRevisionDto,
  ): Promise<RevisionSummary> {
    return this.documentsService.nameRevision(id, revisionNumber, body);
  }
}
