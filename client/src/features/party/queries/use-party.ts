import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { loadParty, onPartyChanged } from '@/bridge/party';
import { loadPlaybackStatus, onPlaybackStatusChanged } from '@/bridge/playback-status';
import { PARTY, PLAYBACK_STATUS } from '@/shared/query-keys';

/** Who joined and what is on stage, kept current by the host's events. */
export function usePartyQuery() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: PARTY, queryFn: loadParty });

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    void onPartyChanged((snapshot) => {
      queryClient.setQueryData(PARTY, snapshot);
    }).then((stop) => {
      if (cancelled) {
        stop();
        return undefined;
      }
      unlisten = stop;
      // Anything that changed before the subscription existed is picked up here.
      void queryClient.invalidateQueries({ queryKey: PARTY, exact: true });
      return undefined;
    });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [queryClient]);

  return query;
}

/** Whether the host's playback surface is up, and what it offers right now. */
export function usePlaybackStatusQuery() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: PLAYBACK_STATUS, queryFn: loadPlaybackStatus });

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    void onPlaybackStatusChanged((status) => {
      queryClient.setQueryData(PLAYBACK_STATUS, status);
    }).then((stop) => {
      if (cancelled) {
        stop();
        return undefined;
      }
      unlisten = stop;
      // A song that just ended may have reported idle before this subscribed.
      void queryClient.invalidateQueries({ queryKey: PLAYBACK_STATUS });
      return undefined;
    });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [queryClient]);

  return query;
}
