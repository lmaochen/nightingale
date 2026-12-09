import { PauseIcon, PlayIcon, SkipForwardIcon, SlidersHorizontalIcon } from 'lucide-react';

import type { PartyCommand, PartyControl } from '@/bridge/party';
import type { PlaybackControl, PlaybackOptions, PlaybackProgress } from '@/bridge/playback-remote';
import { RemotePlaybackSettings } from '@/features/remote/remote-playback-settings';
import { t, useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import { Empty, EmptyDescription, EmptyMedia } from '@/shared/components/ui/empty';

const ACTION_CLASS = 'h-14 flex-1 text-sm [&_svg]:size-5';

function RemoteUnavailable({ message }: { message: string }) {
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <SlidersHorizontalIcon aria-hidden="true" />
      </EmptyMedia>
      <EmptyDescription className="text-sm">{message}</EmptyDescription>
    </Empty>
  );
}

const HOST_ONLY_CONTROLS: ReadonlySet<PlaybackControl['type']> = new Set([
  'seek',
  'toggle-mic',
  'select-mic',
  'toggle-monitoring',
]);

const isPartyControl = (control: PlaybackControl): control is PartyControl =>
  !HOST_ONLY_CONTROLS.has(control.type);

type SkipButtonsProps = {
  progress: PlaybackProgress;
  busy: boolean;
  onControl: (control: PartyControl) => void;
};

/** The host only offers these while they apply. */
function SkipButtons({ progress, busy, onControl }: SkipButtonsProps) {
  if (!progress.skipIntro && !progress.skipOutro && !progress.skipGap) {
    return null;
  }

  return (
    <div className="flex gap-2">
      {progress.skipIntro ? (
        <Button
          variant="outline"
          className="h-12 flex-1"
          disabled={busy}
          onClick={() => onControl({ type: 'skip-intro' })}
        >
          {t('playback.playbackHud.skipIntro')}
        </Button>
      ) : null}
      {progress.skipGap ? (
        <Button
          variant="outline"
          className="h-12 flex-1"
          disabled={busy}
          onClick={() => onControl({ type: 'skip-gap' })}
        >
          {t('playback.playbackHud.skipGap')}
        </Button>
      ) : null}
      {progress.skipOutro ? (
        <Button
          variant="outline"
          className="h-12 flex-1"
          disabled={busy}
          onClick={() => onControl({ type: 'skip-outro' })}
        >
          {t('playback.playbackHud.skipOutro')}
        </Button>
      ) : null}
    </div>
  );
}

type GuestRemoteProps = {
  allowed: boolean;
  /** A song is waiting on the party screen and nothing is playing yet. */
  canStart: boolean;
  progress: PlaybackProgress | undefined;
  options: PlaybackOptions | undefined;
  busy: boolean;
  onCommand: (command: PartyCommand) => void;
  onControl: (control: PartyControl) => void;
};

/** Requests to the host's playback surface; the phone plays nothing itself. */
export function GuestRemote({
  allowed,
  canStart,
  progress,
  options,
  busy,
  onCommand,
  onControl,
}: GuestRemoteProps) {
  useTranslation();

  if (!allowed) {
    return <RemoteUnavailable message={t('party.remote.off')} />;
  }
  if (progress?.active !== true) {
    return canStart ? (
      <Button
        className="h-14 text-sm [&_svg]:size-5"
        disabled={busy}
        onClick={() => onCommand('start')}
      >
        <PlayIcon aria-hidden="true" />
        {t('party.remote.startNext')}
      </Button>
    ) : (
      <RemoteUnavailable message={t('party.remote.idle')} />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-2">
        <Button
          className={ACTION_CLASS}
          disabled={busy || progress.finished}
          onClick={() => onCommand(progress.paused ? 'resume' : 'pause')}
        >
          {progress.paused ? <PlayIcon aria-hidden="true" /> : <PauseIcon aria-hidden="true" />}
          {t(progress.paused ? 'remote.queue.resume' : 'remote.queue.pause')}
        </Button>
        <Button
          variant="outline"
          className={ACTION_CLASS}
          disabled={busy}
          onClick={() => onCommand('skip')}
        >
          <SkipForwardIcon aria-hidden="true" />
          {t('party.remote.skipSong')}
        </Button>
      </div>

      <SkipButtons progress={progress} busy={busy} onControl={onControl} />

      {options === undefined || options.themeKey === '' ? null : (
        <RemotePlaybackSettings
          options={options}
          microphones={false}
          onControl={(control) => {
            if (isPartyControl(control)) {
              onControl(control);
            }
          }}
        />
      )}
    </div>
  );
}
