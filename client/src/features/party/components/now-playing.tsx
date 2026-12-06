import { MicVocalIcon, MusicIcon, PauseIcon } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { PartyStage } from '@/bridge/party';
import type { PlaybackProgress } from '@/bridge/playback-remote';
import { useRemoteTransport } from '@/features/remote/hooks/use-remote-playback';
import { t, useTranslation } from '@/i18n';
import { Badge } from '@/shared/components/ui/badge';
import { Progress } from '@/shared/components/ui/progress';

const NO_SEEK = () => undefined;

const formatClock = (seconds: number): string => {
  const whole = Math.max(0, Math.floor(seconds));

  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
};

/** Follows the host's published clock; the phone never keeps its own. */
function StageProgress({ progress }: { progress: PlaybackProgress }) {
  const { getCurrentTime, subscribe, duration } = useRemoteTransport(progress, NO_SEEK);
  const [time, setTime] = useState(getCurrentTime);

  useEffect(() => subscribe(setTime), [subscribe]);

  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
      <span>{formatClock(time)}</span>
      <Progress
        value={time}
        max={duration}
        aria-label={t('party.stage.progress')}
        className="flex-1"
      />
      <span>{formatClock(duration)}</span>
    </div>
  );
}

type NowPlayingProps = {
  stage: PartyStage | null;
  progress: PlaybackProgress | undefined;
};

/** What the room is hearing right now, as the host reports it. */
export function NowPlaying({ stage, progress }: NowPlayingProps) {
  useTranslation();

  // A stage without a live playback surface is a leftover, not a song.
  if (stage === null || progress?.active !== true) {
    return (
      <div className="flex items-center gap-3 rounded-xl border border-dashed p-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
          <MusicIcon className="size-5" aria-hidden="true" />
        </span>
        <p className="text-sm text-muted-foreground">{t('party.stage.idle')}</p>
      </div>
    );
  }

  return (
    <section
      className="flex flex-col gap-3 rounded-xl border bg-card p-3"
      aria-label={t('party.stage.nowPlaying')}
    >
      <div className="flex items-center gap-3">
        <span className="grid size-12 shrink-0 place-items-center rounded-lg bg-primary/15 text-primary">
          {progress.paused ? (
            <PauseIcon className="size-5" aria-hidden="true" />
          ) : (
            <MicVocalIcon className="size-5" aria-hidden="true" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[0.65rem] font-medium tracking-wider text-muted-foreground uppercase">
            {t(progress.paused ? 'party.stage.paused' : 'party.stage.nowPlaying')}
          </p>
          <p className="truncate text-base leading-tight font-semibold">{stage.title}</p>
          <p className="truncate text-sm text-muted-foreground">{stage.artist}</p>
        </div>
        {stage.singer === null ? null : (
          <Badge variant="secondary" className="h-6 max-w-28 px-2.5 text-xs">
            <span className="truncate">{stage.singer}</span>
          </Badge>
        )}
      </div>
      <StageProgress progress={progress} />
    </section>
  );
}
