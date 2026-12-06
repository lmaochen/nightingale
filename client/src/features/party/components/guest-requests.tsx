import {
  useRequestedSongs,
  type RequestedSongStage,
} from '@/features/party/hooks/use-requested-songs';
import { SongRequestPanel } from '@/features/song-requests/components/song-request-panel';
import type { TranslationKey } from '@/i18n';
import { t, useTranslation } from '@/i18n';

const STAGE_LABELS = {
  downloading: 'party.requests.downloading',
  waiting: 'party.requests.waiting',
  queued: 'party.requests.queued',
  failed: 'party.requests.failed',
} satisfies Record<Exclude<RequestedSongStage['kind'], 'analyzing'>, TranslationKey>;

const stageLabel = (stage: RequestedSongStage): string =>
  stage.kind === 'analyzing'
    ? t('party.requests.analyzing', { percent: stage.percent })
    : t(STAGE_LABELS[stage.kind]);

/** Ask the host to download a song that is not in the library yet. */
export function GuestRequests({ token }: { token: string }) {
  useTranslation();
  const { requested, follow } = useRequestedSongs(token);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain">
      <p className="text-sm text-muted-foreground">{t('party.requests.description')}</p>
      <SongRequestPanel audience="guest" onQueued={follow} />

      {requested.length === 0 ? null : (
        <ul className="divide-y rounded-md border px-3" aria-live="polite">
          {requested.map((song) => (
            <li key={song.key} className="flex items-center justify-between gap-3 py-2 text-sm">
              <div className="min-w-0">
                <p className="truncate">{song.title}</p>
                <p className="truncate text-xs text-muted-foreground">{song.artist}</p>
              </div>
              <span className="shrink-0 text-xs text-muted-foreground">
                {stageLabel(song.stage)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
