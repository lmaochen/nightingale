import type { PartyCommand, PartyControl } from '@/bridge/party';
import type { PlaybackControl, PlaybackOptions, PlaybackProgress } from '@/bridge/playback-remote';
import { RemotePlaybackSettings } from '@/features/remote/remote-playback-settings';
import { t, useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';

const isPartyControl = (control: PlaybackControl): control is PartyControl =>
  control.type === 'skip-intro' ||
  control.type === 'skip-outro' ||
  control.type === 'set-guide-volume' ||
  control.type === 'select-theme' ||
  control.type === 'select-flavor';

type SkipButtonsProps = {
  progress: PlaybackProgress;
  busy: boolean;
  onControl: (control: PartyControl) => void;
};

/** The host only offers these while they apply. */
function SkipButtons({ progress, busy, onControl }: SkipButtonsProps) {
  if (!progress.skipIntro && !progress.skipOutro) {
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
  progress: PlaybackProgress | undefined;
  options: PlaybackOptions | undefined;
  busy: boolean;
  onCommand: (command: PartyCommand) => void;
  onControl: (control: PartyControl) => void;
};

/** Requests to the host's playback surface; the phone plays nothing itself. */
export function GuestRemote({
  allowed,
  progress,
  options,
  busy,
  onCommand,
  onControl,
}: GuestRemoteProps) {
  useTranslation();

  if (!allowed) {
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">{t('party.remote.off')}</p>
    );
  }
  if (progress?.active !== true) {
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">{t('party.remote.idle')}</p>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-2">
        <Button
          variant="outline"
          className="h-12 flex-1"
          disabled={busy || progress.finished}
          onClick={() => onCommand(progress.paused ? 'resume' : 'pause')}
        >
          {t(progress.paused ? 'remote.queue.resume' : 'remote.queue.pause')}
        </Button>
        <Button
          variant="outline"
          className="h-12 flex-1"
          disabled={busy}
          onClick={() => onCommand('skip')}
        >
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
