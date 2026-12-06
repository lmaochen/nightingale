import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { useSongRequestQueue } from '@/features/song-requests/queries/use-song-request-queue';
import { ANALYSIS_QUEUE, MENU, SONGS, SONGS_META } from '@/shared/query-keys';

/** Refreshes the library views whenever another requested song finishes downloading. */
export function useSongRequestLibrarySync() {
  const queryClient = useQueryClient();
  const { data: jobs } = useSongRequestQueue();
  const seenDoneRef = useRef<Set<string> | null>(null);

  useEffect(() => {
    if (!jobs) {
      return;
    }
    const done = new Set(jobs.filter((job) => job.status.state === 'done').map((job) => job.id));
    const seen = seenDoneRef.current;
    seenDoneRef.current = done;
    if (seen === null || [...done].every((id) => seen.has(id))) {
      return;
    }
    void queryClient.invalidateQueries({ queryKey: SONGS });
    void queryClient.invalidateQueries({ queryKey: SONGS_META });
    void queryClient.invalidateQueries({ queryKey: MENU });
    void queryClient.invalidateQueries({ queryKey: ANALYSIS_QUEUE });
  }, [jobs, queryClient]);
}
