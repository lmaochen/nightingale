import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { onEventsResynced } from '@/bridge/runtime';

/**
 * Event-driven mirrors (queue, playback progress, party) are only as fresh as
 * the last event. When the stream lost events, reload whatever is on screen.
 */
export function useEventResync(): void {
  const queryClient = useQueryClient();

  useEffect(
    () =>
      onEventsResynced(() => {
        void queryClient.invalidateQueries();
      }),
    [queryClient],
  );
}
