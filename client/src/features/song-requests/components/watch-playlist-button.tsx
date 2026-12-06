import { EyeIcon } from 'lucide-react';

import { useWatchPlaylist } from '@/features/song-requests/mutations/use-watched-playlist-mutations';
import { useWatchedPlaylists } from '@/features/song-requests/queries/use-watched-playlists';
import { useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';

export const WatchPlaylistButton = ({ playlistId }: { playlistId: string }) => {
  const { t } = useTranslation();
  const { data: watched = [] } = useWatchedPlaylists();
  const watch = useWatchPlaylist();
  const isWatched = watched.some((playlist) => playlist.id === playlistId);

  return (
    <Button
      size="sm"
      variant="outline"
      onClick={() => watch.mutate(`https://open.spotify.com/playlist/${playlistId}`)}
      disabled={isWatched || watch.isLoading}
    >
      <EyeIcon />
      {isWatched ? t('songRequests.watching') : t('songRequests.watch')}
    </Button>
  );
};
