import { MicVocalIcon, PauseIcon } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { PartyStage } from '@/bridge/party';
import type { PlaybackProgress } from '@/bridge/playback-remote';
import { useRemoteTransport } from '@/features/remote/hooks/use-remote-playback';
import { t, useTranslation } from '@/i18n';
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
    return <p className="text-sm text-muted-foreground">{t('party.stage.idle')}</p>;
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {t('party.stage.nowPlaying')}
        </p>
        {progress.paused ? (
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <PauseIcon className="size-3" aria-hidden="true" />
            {t('party.stage.paused')}
          </span>
        ) : null}
      </div>
      <p className="truncate text-base font-semibold">{stage.title}</p>
      <p className="truncate text-sm text-muted-foreground">{stage.artist}</p>
      {stage.singer === null ? null : (
        <p className="flex min-w-0 items-center gap-1 text-sm text-primary">
          <MicVocalIcon className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate">{stage.singer}</span>
        </p>
      )}
      <StageProgress progress={progress} />
    </div>
  );
}
