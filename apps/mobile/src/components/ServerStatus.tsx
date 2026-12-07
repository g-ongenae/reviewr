import { isServerUnreachable } from '@reviewr/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { ErrorBanner } from '@/components/ErrorBanner';
import { api, queryKeys, reachability } from '@/lib/api';

const OfflineBannerContext = createContext<
  | {
      expanded: boolean;
      setExpanded: (expanded: boolean) => void;
    }
  | undefined
>(undefined);

/**
 * Shows a single "Server unreachable" notification while the API can't be reached, checks in the background whether
 * it is back, then reloads whatever failed in the meantime.
 */
export const ServerStatus = ({ children }: { children: ReactNode }) => {
  const queryClient = useQueryClient();
  const unreachable = useSyncExternalStore(reachability.subscribe, reachability.isUnreachable);
  const [expanded, setExpanded] = useState(true);

  // The next outage starts expanded, even if the previous one was dismissed.
  if (!unreachable && !expanded) setExpanded(true);

  useQuery({
    queryKey: queryKeys.health,
    queryFn: () => api.health(),
    enabled: unreachable,
    refetchInterval: 5000,
    retry: false,
  });

  useEffect(() => {
    if (!unreachable) {
      void queryClient.invalidateQueries({ predicate: (query) => isServerUnreachable(query.state.error) });
    }
  }, [unreachable, queryClient]);

  return (
    <OfflineBannerContext.Provider value={unreachable ? { expanded, setExpanded } : undefined}>
      {children}
    </OfflineBannerContext.Provider>
  );
};

export const ServerStatusScreen = ({ children }: { children: ReactNode }) => {
  const visibility = useContext(OfflineBannerContext);
  return (
    <View style={styles.screen}>
      {visibility !== undefined && (
        <ErrorBanner
          title="Server unreachable"
          detail="Keep writing, we’ll reconnect on our own."
          shortLabel="Offline"
          visibility={visibility}
        />
      )}
      <View style={styles.screen}>{children}</View>
    </View>
  );
};

const styles = StyleSheet.create({
  screen: { flex: 1 },
});
