import { Loader2Icon, SearchIcon } from 'lucide-react';
import type { FormEvent } from 'react';
import { useMemo, useState } from 'react';

import { canAdminister } from '@/bridge/account';
import {
  isSongRequestActive,
  type RequestTrack,
  type SongRequestAudience,
  type SongRequestJob,
  type SongRequestLookup,
} from '@/bridge/song-requests';
import { WatchPlaylistButton } from '@/features/song-requests/components/watch-playlist-button';
import {
  useClearFinishedSongRequests,
  useEnqueueSongRequests,
  useSongRequestLookup,
} from '@/features/song-requests/mutations/use-song-request-mutations';
import { useSongRequestQueue } from '@/features/song-requests/queries/use-song-request-queue';
import { jobLabel, statusLabel } from '@/features/song-requests/utils/status-label';
import { useTranslation, tp, type TranslationKey } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import { Input } from '@/shared/components/ui/input';
import { formatSeconds } from '@/shared/utils/format-duration';

type SongRequestPanelProps = {
  audience: SongRequestAudience;
  disabled?: boolean;
  onQueued?: (tracks: readonly RequestTrack[]) => void;
};

const LIST_TITLE_KEYS = {
  album: 'songRequests.kind.album',
  playlist: 'songRequests.kind.playlist',
  artist: 'songRequests.kind.artist',
} satisfies Record<'album' | 'playlist' | 'artist', TranslationKey>;

const artistLine = (track: RequestTrack, unknownArtist: string): string => {
  const artists = track.artists.length > 0 ? track.artists.join(', ') : unknownArtist;
  return track.album !== null && track.album !== '' ? `${artists} · ${track.album}` : artists;
};

const ListHeader = ({
  result,
  audience,
  onAddAll,
  disabled,
}: {
  result: SongRequestLookup;
  audience: SongRequestAudience;
  onAddAll: () => void;
  disabled: boolean;
}) => {
  const { t } = useTranslation();
  if (result.kind === 'search' || result.kind === 'track') {
    return null;
  }
  const shown = result.tracks.length;

  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-border/60 bg-muted/30 p-2">
      <div className="min-w-0">
        <p className="truncate text-sm font-medium">
          {result.title ?? t(LIST_TITLE_KEYS[result.kind])}
        </p>
        <p className="text-xs text-muted-foreground">
          {shown < result.total
            ? t('songRequests.limitedList', { shown, total: result.total })
            : tp('songRequests.trackCount', result.total)}
        </p>
      </div>
      <div className="flex shrink-0 gap-2">
        {audience === 'host' &&
          canAdminister() &&
          result.kind === 'playlist' &&
          result.id !== null && <WatchPlaylistButton playlistId={result.id} />}
        <Button size="sm" onClick={onAddAll} disabled={disabled || shown === 0}>
          {tp('songRequests.addAll', shown)}
        </Button>
      </div>
    </div>
  );
};

const QueueList = ({
  jobs,
  audience,
}: {
  jobs: SongRequestJob[];
  audience: SongRequestAudience;
}) => {
  const { t } = useTranslation();
  const clearFinished = useClearFinishedSongRequests();
  const hasFinished = jobs.some((job) => !isSongRequestActive(job.status));

  return (
    <section
      aria-label={t('songRequests.downloads')}
      className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-border/60 p-2"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium text-muted-foreground">{t('songRequests.downloads')}</p>
        {audience === 'host' && hasFinished && (
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-xs"
            onClick={() => clearFinished.mutate()}
            disabled={clearFinished.isLoading}
          >
            {t('songRequests.clearFinished')}
          </Button>
        )}
      </div>
      {jobs.map((job) => (
        <div key={job.id} className="flex items-center justify-between gap-3 text-xs">
          <span className="min-w-0 truncate">
            {job.track.title}
            {job.track.artists.length > 0 ? ` - ${job.track.artists.join(', ')}` : ''}
          </span>
          <span
            className={
              job.status.state === 'failed'
                ? 'max-w-1/2 shrink-0 truncate text-destructive'
                : 'shrink-0 text-muted-foreground'
            }
            title={job.status.state === 'failed' ? job.status.message : undefined}
          >
            {isSongRequestActive(job.status) && job.status.state !== 'queued' && (
              <Loader2Icon className="mr-1 inline size-3 animate-spin motion-reduce:animate-none" />
            )}
            {jobLabel(job, t)}
          </span>
        </div>
      ))}
    </section>
  );
};

export const SongRequestPanel = ({
  audience,
  disabled = false,
  onQueued,
}: SongRequestPanelProps) => {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const lookup = useSongRequestLookup(audience);
  const enqueue = useEnqueueSongRequests(audience);
  const { data: jobs = [] } = useSongRequestQueue();
  const result = lookup.data;
  const trimmed = query.trim();

  const jobByTrack = useMemo(() => {
    const byTrack = new Map<string, SongRequestJob>();
    for (const job of jobs) {
      byTrack.set(job.track.id, job);
    }
    return byTrack;
  }, [jobs]);

  const handleSearch = (event: FormEvent) => {
    event.preventDefault();
    if (trimmed) {
      lookup.mutate(trimmed);
    }
  };

  const queueTracks = (tracks: readonly RequestTrack[]) => {
    enqueue.mutate(tracks, {
      onSuccess: (outcome) => {
        if (outcome.added > 0) {
          onQueued?.(tracks);
        }
      },
    });
  };

  const busy = disabled || enqueue.isLoading;

  return (
    <div className="min-w-0 space-y-3">
      <form onSubmit={handleSearch} className="flex flex-col gap-2 sm:flex-row">
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('songRequests.placeholder')}
          aria-label={t('songRequests.placeholder')}
          maxLength={500}
          disabled={disabled}
        />
        <Button type="submit" disabled={disabled || lookup.isLoading || !trimmed}>
          {lookup.isLoading ? (
            <Loader2Icon className="animate-spin motion-reduce:animate-none" />
          ) : (
            <SearchIcon />
          )}
          {t('songRequests.search')}
        </Button>
      </form>

      {result && (
        <div className="space-y-2">
          <ListHeader
            result={result}
            audience={audience}
            disabled={busy}
            onAddAll={() => queueTracks(result.tracks)}
          />
          <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
            {result.tracks.map((track) => {
              const job = jobByTrack.get(track.id);
              const requestedJob = job !== undefined && job.status.state !== 'failed' ? job : null;
              return (
                <div
                  key={track.id}
                  className="flex items-center justify-between gap-3 rounded-md border border-border/60 p-2"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{track.title}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {artistLine(track, t('songRequests.unknownArtist'))}
                      {track.duration_ms !== null
                        ? ` · ${formatSeconds(track.duration_ms / 1000)}`
                        : ''}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    onClick={() => queueTracks([track])}
                    disabled={busy || requestedJob !== null}
                  >
                    {requestedJob === null
                      ? t('songRequests.add')
                      : statusLabel(requestedJob.status, t)}
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {jobs.length > 0 && <QueueList jobs={jobs} audience={audience} />}
    </div>
  );
};
