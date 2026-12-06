import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import {
  clearFinishedSongRequests,
  enqueueSongRequests,
  lookupSongRequest,
  type RequestTrack,
  type SongRequestAudience,
} from '@/bridge/song-requests';
import { t, tp } from '@/i18n';
import { SONG_REQUEST_QUEUE } from '@/shared/query-keys';

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const useSongRequestLookup = (audience: SongRequestAudience) =>
  useMutation({
    mutationFn: async (query: string) => await lookupSongRequest(query, audience),
    onSuccess: (result) => {
      if (result.tracks.length === 0) {
        toast.info(t('songRequests.noResults'));
      }
    },
    onError: (error: unknown) => {
      toast.error(t('songRequests.lookupFailed', { message: errorMessage(error) }));
    },
  });

export const useEnqueueSongRequests = (audience: SongRequestAudience) => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (tracks: readonly RequestTrack[]) =>
      await enqueueSongRequests(tracks, audience),
    onSuccess: (outcome) => {
      void queryClient.invalidateQueries({ queryKey: SONG_REQUEST_QUEUE });
      if (outcome.added > 0) {
        toast.success(tp('songRequests.queued', outcome.added));
      } else {
        toast.info(t('songRequests.alreadyQueued'));
      }
    },
    onError: (error: unknown) => {
      toast.error(t('songRequests.queueFailed', { message: errorMessage(error) }));
    },
  });
};

export const useClearFinishedSongRequests = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: clearFinishedSongRequests,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: SONG_REQUEST_QUEUE });
    },
    onError: (error: unknown) => {
      toast.error(t('songRequests.clearFailed', { message: errorMessage(error) }));
    },
  });
};
