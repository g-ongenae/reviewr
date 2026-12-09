import { describe, expect, it } from 'vitest';
import { sameTextMoved } from './versionRequest';

const draftConflict = (content: string, draftVersion: number) => ({
  statusCode: 409,
  message: 'Conflict',
  code: 'draft_conflict' as const,
  draft: { content, draftVersion, baseRevision: 2 },
});

describe('sameTextMoved', () => {
  it('holds for a later draft with the very text asked for', () => {
    expect(sameTextMoved(draftConflict('Mine.', 5), 'Mine.', 4)).toBe(true);
  });

  it('does not hold for another text, an older counter, or another conflict', () => {
    expect(sameTextMoved(draftConflict('Theirs.', 5), 'Mine.', 4)).toBe(false);
    expect(sameTextMoved(draftConflict('Mine. ', 5), 'Mine.', 4)).toBe(false);
    expect(sameTextMoved(draftConflict('Mine.', 4), 'Mine.', 4)).toBe(false);
    expect(
      sameTextMoved({ statusCode: 409, message: 'Conflict', code: 'stale_revision', revision: 3 }, 'Mine.', 4),
    ).toBe(false);
    expect(sameTextMoved(undefined, 'Mine.', 4)).toBe(false);
  });
});
