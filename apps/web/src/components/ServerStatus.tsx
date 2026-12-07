import { isServerUnreachable } from '@reviewr/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useEffect, useSyncExternalStore } from 'react';
import { api, queryKeys, reachability } from '../api';
import { ErrorBanner } from './ErrorBanner';

interface Props {
  /** How often to check whether the server is back, in milliseconds. */
  probeInterval?: number;
  /** Other notifications, shown under this one. */
  children?: ReactNode;
}

/**
 * Shows a single "Server unreachable" notification while the API can't be reached, checks in the background whether
 * it is back, then reloads whatever failed in the meantime.
 */
export const ServerStatus = ({ probeInterval = 5000, children }: Props) => {
  const queryClient = useQueryClient();
  const unreachable = useSyncExternalStore(reachability.subscribe, reachability.isUnreachable);

  useQuery({
    queryKey: queryKeys.health,
    queryFn: () => api.health(),
    enabled: unreachable,
    refetchInterval: probeInterval,
    retry: false,
  });

  useEffect(() => {
    if (!unreachable) {
      void queryClient.invalidateQueries({ predicate: (query) => isServerUnreachable(query.state.error) });
    }
  }, [unreachable, queryClient]);

  return (
    <>
      <div className="server-banner" role="status" aria-live="polite">
        {unreachable && (
          <ErrorBanner
            title="Server unreachable"
            detail="Keep writing, we’ll reconnect on our own."
            shortLabel="Offline"
          />
        )}
      </div>
      <div className="toast-region" role="status" aria-live="polite">
        {children}
      </div>
    </>
  );
};
