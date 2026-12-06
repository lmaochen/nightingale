import { MicVocalIcon } from 'lucide-react';

import { usePlaybackQueueQuery } from '@/features/playback-queue/use-playback-queue';
import { t, useTranslation } from '@/i18n';
import { cn } from '@/shared/utils/cn';

type PartyTickerProps = {
  singer: string | undefined;
  className?: string;
};

/** Booth playback: who is singing and who should get ready. */
export function PartyTicker({ singer, className }: PartyTickerProps) {
  useTranslation();
  const { data: entries = [] } = usePlaybackQueueQuery();
  const next = entries.at(0);

  if (singer === undefined && next === undefined) {
    return null;
  }

  return (
    <div
      className={cn(
        'pointer-events-none flex max-w-3xl flex-col gap-1 rounded-md border border-white/20 bg-black/55 px-3 py-2 text-white backdrop-blur-sm',
        className,
      )}
    >
      {singer === undefined ? null : (
        <p className="flex min-w-0 items-center gap-2 text-sm">
          <MicVocalIcon className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate">{singer}</span>
        </p>
      )}
      {next === undefined ? null : (
        <p className="truncate text-xs text-white/75">
          {next.requestedBy === null
            ? t('party.ticker.nextSong', { title: next.song.title })
            : t('party.ticker.nextSinger', {
                title: next.song.title,
                singer: next.requestedBy.name,
              })}
        </p>
      )}
    </div>
  );
}
