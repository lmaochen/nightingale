import { CircleAlertIcon, ClockIcon, DownloadIcon, Loader2Icon } from 'lucide-react';

import {
  isSongRequestActive,
  type SongRequestJob,
  type SongRequestStatus,
} from '@/bridge/song-requests';
import { useClearFinishedSongRequests } from '@/features/song-requests/mutations/use-song-request-mutations';
import { useSongRequestQueue } from '@/features/song-requests/queries/use-song-request-queue';
import { allDoneIn, jobLabel, statusLabel } from '@/features/song-requests/utils/status-label';
import { tp, useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import { cn } from '@/shared/utils/cn';
import { formatEta } from '@/shared/utils/format-eta';

const BAR_DELAYS_MS = [0, 180, 360, 540];

const StatusTile = ({ status }: { status: SongRequestStatus }) => {
  if (status.state === 'downloading') {
    return (
      <span className="flex h-5 items-end gap-0.5">
        {BAR_DELAYS_MS.map((delay) => (
          <span
            key={delay}
            className="h-full w-1 origin-bottom animate-request-bar rounded-full bg-primary motion-reduce:animate-none"
            style={{ animationDelay: `${delay}ms` }}
          />
        ))}
      </span>
    );
  }
  if (status.state === 'failed') {
    return <CircleAlertIcon className="size-5 text-destructive" />;
  }
  if (status.state === 'queued') {
    return <ClockIcon className="size-5 text-muted-foreground" />;
  }
  return <Loader2Icon className="size-5 animate-spin text-primary motion-reduce:animate-none" />;
};

const DownloadRow = ({ job }: { job: SongRequestJob }) => {
  const { t } = useTranslation();
  const working = isSongRequestActive(job.status) && job.status.state !== 'queued';
  const failed = job.status.state === 'failed';

  return (
    <li className="relative flex animate-in items-center gap-3 overflow-hidden px-3 py-2 duration-300 fade-in slide-in-from-left-2">
      <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-muted">
        <StatusTile status={job.status} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{job.track.title}</p>
        <p className="truncate text-xs text-muted-foreground">
          {job.track.artists.length > 0
            ? job.track.artists.join(', ')
            : t('songRequests.unknownArtist')}
        </p>
      </div>
      <span
        className={cn(
          'max-w-1/2 shrink-0 truncate text-xs',
          failed ? 'text-destructive' : 'text-muted-foreground',
        )}
        title={failed ? statusLabel(job.status, t) : undefined}
      >
        {jobLabel(job, t)}
      </span>
      {working && (
        <span
          aria-hidden
          className="absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-primary/10"
        >
          <span className="block h-full w-1/3 animate-request-shimmer bg-linear-to-r from-transparent via-primary to-transparent motion-reduce:animate-none" />
        </span>
      )}
    </li>
  );
};

export const SongRequestDownloads = () => {
  const { t } = useTranslation();
  const { data: jobs = [] } = useSongRequestQueue();
  const clearFinished = useClearFinishedSongRequests();
  const visible = jobs.filter((job) => job.status.state !== 'done');

  if (visible.length === 0) {
    return null;
  }

  const activeCount = visible.filter((job) => isSongRequestActive(job.status)).length;
  const hasFailed = activeCount < visible.length;
  const doneIn = allDoneIn(visible);

  return (
    <section
      aria-label={t('songRequests.downloads')}
      className="animate-in overflow-hidden rounded-lg border border-border/60 bg-card/40 duration-300 fade-in slide-in-from-top-2"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
        <p className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <DownloadIcon
            className={cn(
              'size-3.5',
              activeCount > 0 && 'animate-bounce motion-reduce:animate-none',
            )}
          />
          {activeCount > 0 ? tp('songRequests.queued', activeCount) : t('songRequests.downloads')}
          {doneIn !== null && (
            <span className="font-normal">
              {t('songRequests.doneIn', { eta: formatEta(doneIn) })}
            </span>
          )}
        </p>
        {hasFailed && (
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
      <ul className="themed-scrollbar max-h-56 divide-y divide-border/40 overflow-y-auto">
        {visible.map((job) => (
          <DownloadRow key={job.id} job={job} />
        ))}
      </ul>
    </section>
  );
};
