import { useQuery } from '@tanstack/react-query';

import { loadWatchedPlaylists } from '@/bridge/song-requests';
import { SONG_REQUEST_WATCHES } from '@/shared/query-keys';

const CHECKING_POLL_MS = 2000;
const IDLE_POLL_MS = 60_000;

export const useWatchedPlaylists = () =>
  useQuery({
    queryKey: SONG_REQUEST_WATCHES,
    queryFn: loadWatchedPlaylists,
    refetchInterval: (playlists) =>
      playlists?.some((playlist) => playlist.checking) === true ? CHECKING_POLL_MS : IDLE_POLL_MS,
  });
