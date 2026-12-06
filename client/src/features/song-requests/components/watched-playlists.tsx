import { Loader2Icon, RefreshCwIcon, XIcon } from 'lucide-react';

import type { WatchedPlaylist } from '@/bridge/song-requests';
import {
  useCheckWatchedPlaylist,
  useUnwatchPlaylist,
} from '@/features/song-requests/mutations/use-watched-playlist-mutations';
import { useWatchedPlaylists } from '@/features/song-requests/queries/use-watched-playlists';
import { formatDate, tp, useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';

const checkedAt = (seconds: number): string =>
  formatDate(new Date(seconds * 1000), { dateStyle: 'medium', timeStyle: 'short' });

const PlaylistStatus = ({ playlist }: { playlist: WatchedPlaylist }) => {
  const { t } = useTranslation();
  if (playlist.checking) {
    return <p className="text-xs text-muted-foreground">{t('songRequests.checking')}</p>;
  }
  if (playlist.last_checked === null) {
    return <p className="text-xs text-muted-foreground">{t('songRequests.neverChecked')}</p>;
  }
  const time = checkedAt(playlist.last_checked);
  if (playlist.last_error !== null) {
    return (
      <p className="truncate text-xs text-destructive" title={playlist.last_error}>
        {t('songRequests.lastCheckFailed', { time, message: playlist.last_error })}
      </p>
    );
  }
  return (
    <p className="text-xs text-muted-foreground">
      {tp('songRequests.lastCheck', playlist.last_added, { time })}
    </p>
  );
};

export const WatchedPlaylists = () => {
  const { t } = useTranslation();
  const { data: playlists = [] } = useWatchedPlaylists();
  const check = useCheckWatchedPlaylist();
  const unwatch = useUnwatchPlaylist();

  if (playlists.length === 0) {
    return null;
  }

  return (
    <section aria-label={t('songRequests.watched')} className="space-y-2">
      <div>
        <p className="text-sm font-medium">{t('songRequests.watched')}</p>
        <p className="text-xs text-muted-foreground">{t('songRequests.watchedHint')}</p>
      </div>
      <ul className="max-h-48 space-y-1 overflow-y-auto">
        {playlists.map((playlist) => (
          <li
            key={playlist.id}
            className="flex items-center justify-between gap-2 rounded-md border border-border/60 p-2"
          >
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">
                {playlist.title ?? t('songRequests.kind.playlist')}
              </p>
              <PlaylistStatus playlist={playlist} />
            </div>
            <div className="flex shrink-0 gap-1">
              <Button
                size="icon"
                variant="ghost"
                className="size-8"
                aria-label={t('songRequests.checkNow')}
                title={t('songRequests.checkNow')}
                onClick={() => check.mutate(playlist.id)}
                disabled={playlist.checking}
              >
                {playlist.checking ? (
                  <Loader2Icon className="animate-spin motion-reduce:animate-none" />
                ) : (
                  <RefreshCwIcon />
                )}
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="size-8"
                aria-label={t('songRequests.stopWatching')}
                title={t('songRequests.stopWatching')}
                onClick={() => unwatch.mutate(playlist.id)}
                disabled={unwatch.isLoading}
              >
                <XIcon />
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
};
