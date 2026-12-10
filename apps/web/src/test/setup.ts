import type { QueryClient } from '@tanstack/react-query';
import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// The API client grabs `fetch` when its module loads: stub it before any test imports it.
vi.stubGlobal('fetch', vi.fn());

/** The query clients of the running test, each with its registry of autosave machines. */
const clients = new Set<QueryClient>();

vi.mock('../queryClient', async (importOriginal) => {
  const original = await importOriginal<typeof import('../queryClient')>();
  return {
    ...original,
    createQueryClient: () => {
      const client = original.createQueryClient();
      clients.add(client);
      return client;
    },
  };
});

afterEach(async () => {
  cleanup();
  // A machine left by the test (a version waiting, a retry) would otherwise go on with real timers once the test
  // switched back to them, and send its requests to the fetch of a later test: a test's requests are its own.
  // Imported here, not above: the API client must load after `fetch` is stubbed.
  const { abandonAutosave } = await import('../autosave/useAutosave');
  for (const client of clients) abandonAutosave(client);
  clients.clear();
});
