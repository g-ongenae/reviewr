import { isServerUnreachable } from '@reviewr/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { usePathname } from 'expo-router';
import { useEffect, useSyncExternalStore } from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ErrorCard } from '@/components/ErrorCard';
import { CloudOffIcon } from '@/components/ToolbarIcons';
import { api, queryKeys, reachability } from '@/lib/api';

/**
 * Shows a single "Server unreachable" notification while the API can't be reached, checks in the background whether
 * it is back, then reloads whatever failed in the meantime.
 */
export const ServerStatus = () => {
  const insets = useSafeAreaInsets();
  // The document list ends with its version line: keep it readable under the notification.
  const lift = usePathname() === '/' ? 24 : 0;
  const queryClient = useQueryClient();
  const unreachable = useSyncExternalStore(reachability.subscribe, reachability.isUnreachable);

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

  if (!unreachable) {
    return null;
  }

  return (
    <View style={[styles.region, { bottom: insets.bottom + 16 + lift }]}>
      <ErrorCard
        title="Server unreachable"
        detail="Keep writing, we’ll reconnect on our own."
        shortLabel="Offline"
        icon={CloudOffIcon}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  // Lets the screen under it be touched, but not the card.
  region: { position: 'absolute', left: 16, right: 16, pointerEvents: 'box-none' },
});
