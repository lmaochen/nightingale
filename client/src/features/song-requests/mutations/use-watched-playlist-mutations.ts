import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { checkWatchedPlaylist, unwatchPlaylist, watchPlaylist } from '@/bridge/song-requests';
import { t } from '@/i18n';
import { SONG_REQUEST_QUEUE, SONG_REQUEST_WATCHES } from '@/shared/query-keys';

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const useRefreshWatches = () => {
  const queryClient = useQueryClient();

  return () => {
    void queryClient.invalidateQueries({ queryKey: SONG_REQUEST_WATCHES });
    void queryClient.invalidateQueries({ queryKey: SONG_REQUEST_QUEUE });
  };
};

export const useWatchPlaylist = () => {
  const refresh = useRefreshWatches();

  return useMutation({
    mutationFn: watchPlaylist,
    onSuccess: () => {
      refresh();
      toast.success(t('songRequests.watchStarted'));
    },
    onError: (error: unknown) => {
      toast.error(t('songRequests.watchFailed', { message: errorMessage(error) }));
    },
  });
};

const useWatchUpdate = (update: (id: string) => Promise<void>) => {
  const refresh = useRefreshWatches();

  return useMutation({
    mutationFn: update,
    onSuccess: refresh,
    onError: (error: unknown) => {
      toast.error(t('songRequests.watchUpdateFailed', { message: errorMessage(error) }));
    },
  });
};

export const useUnwatchPlaylist = () => useWatchUpdate(unwatchPlaylist);

export const useCheckWatchedPlaylist = () => useWatchUpdate(checkWatchedPlaylist);
