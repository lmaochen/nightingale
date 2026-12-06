import { useQuery } from '@tanstack/react-query';

import { isSongRequestActive, loadSongRequestQueue } from '@/bridge/song-requests';
import { SONG_REQUEST_QUEUE } from '@/shared/query-keys';

const ACTIVE_POLL_MS = 1500;
const IDLE_POLL_MS = 5000;

export const useSongRequestQueue = (enabled = true) =>
  useQuery({
    queryKey: SONG_REQUEST_QUEUE,
    queryFn: loadSongRequestQueue,
    enabled,
    refetchInterval: (jobs) =>
      jobs?.some((job) => isSongRequestActive(job.status)) === true ? ACTIVE_POLL_MS : IDLE_POLL_MS,
  });
