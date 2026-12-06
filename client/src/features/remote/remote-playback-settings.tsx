import { ChevronDownIcon, SlidersHorizontalIcon } from 'lucide-react';
import { useState } from 'react';

import type { PlaybackControl, PlaybackOptions, RemoteOption } from '@/bridge/playback-remote';
import { t } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/shared/components/ui/collapsible';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/shared/components/ui/select';
import { Slider } from '@/shared/components/ui/slider';
import { cn } from '@/shared/utils/cn';

const GUIDE_MIN = 0;
const GUIDE_MAX = 100;
const GUIDE_STEP = 5;
const PERCENT = 100;
const LYRICS_SCALE_STEP = 5;

// Toggle state reads from the label; the button itself stays secondary and small.
const TOGGLE_CLASS = 'h-9 px-3 text-xs aria-pressed:bg-accent aria-pressed:text-accent-foreground';

function ControlRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid min-w-0 gap-2">
      <span className="text-sm font-medium text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

function GuideControl({
  options,
  onControl,
}: {
  options: PlaybackOptions;
  onControl: (control: PlaybackControl) => void;
}) {
  // Radix fires on every drag pixel; the host persists on commit only. The
  // draft remembers the host value it was based on, so the next host snapshot
  // replaces it without an effect.
  const [draft, setDraft] = useState<{ percent: number; base: number } | null>(null);
  const percent =
    draft !== null && draft.base === options.guideVolume
      ? draft.percent
      : Math.round(options.guideVolume * GUIDE_MAX);

  return (
    <ControlRow label={t('playback.hud.guidePercent', { percent })}>
      <Slider
        className="py-3.5 [&_[data-slot=slider-thumb]]:size-5"
        min={GUIDE_MIN}
        max={GUIDE_MAX}
        step={GUIDE_STEP}
        value={[percent]}
        aria-label={t('remote.queue.guide')}
        onValueChange={(value) =>
          setDraft({ percent: value[0] ?? GUIDE_MIN, base: options.guideVolume })
        }
        onValueCommit={(value) =>
          onControl({ type: 'set-guide-volume', volume: (value[0] ?? GUIDE_MIN) / GUIDE_MAX })
        }
      />
    </ControlRow>
  );
}

function LyricsScaleControl({
  options,
  onControl,
}: {
  options: PlaybackOptions;
  onControl: (control: PlaybackControl) => void;
}) {
  const [draft, setDraft] = useState<{ percent: number; base: number } | null>(null);
  const hostPercent = Math.round(options.lyricsScale * PERCENT);
  const percent =
    draft !== null && draft.base === options.lyricsScale ? draft.percent : hostPercent;

  return (
    <ControlRow label={t('remote.queue.lyricsSizePercent', { percent })}>
      <Slider
        className="py-3.5 [&_[data-slot=slider-thumb]]:size-5"
        min={Math.round(options.lyricsScaleMin * PERCENT)}
        max={Math.round(options.lyricsScaleMax * PERCENT)}
        step={LYRICS_SCALE_STEP}
        value={[percent]}
        aria-label={t('settings.lyricsScale')}
        onValueChange={(value) =>
          setDraft({ percent: value[0] ?? hostPercent, base: options.lyricsScale })
        }
        onValueCommit={(value) =>
          onControl({ type: 'set-lyrics-scale', scale: (value[0] ?? hostPercent) / PERCENT })
        }
      />
    </ControlRow>
  );
}

function OptionSelect({
  label,
  value,
  options,
  disabled,
  onSelect,
}: {
  label: string;
  value: string;
  options: readonly RemoteOption[];
  disabled?: boolean;
  onSelect: (key: string) => void;
}) {
  return (
    <ControlRow label={label}>
      <Select value={value} disabled={disabled} onValueChange={onSelect}>
        <SelectTrigger className="h-12 w-full min-w-0 text-sm" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {options.map((option) => (
              <SelectItem key={option.key} value={option.key}>
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </ControlRow>
  );
}

function LyricsControls({
  options,
  onControl,
}: {
  options: PlaybackOptions;
  onControl: (control: PlaybackControl) => void;
}) {
  return (
    <>
      {options.lyricsVertical.length > 0 ? (
        <OptionSelect
          label={t('settings.lyricsVerticalPosition')}
          value={options.lyricsVerticalKey}
          options={options.lyricsVertical}
          onSelect={(key) => onControl({ type: 'select-lyrics-vertical', key })}
        />
      ) : null}

      {options.lyricsHorizontal.length > 0 ? (
        <OptionSelect
          label={t('settings.lyricsHorizontalPosition')}
          value={options.lyricsHorizontalKey}
          options={options.lyricsHorizontal}
          onSelect={(key) => onControl({ type: 'select-lyrics-horizontal', key })}
        />
      ) : null}

      {options.lyricsScaleMax > options.lyricsScaleMin ? (
        <LyricsScaleControl options={options} onControl={onControl} />
      ) : null}
    </>
  );
}

function MicControl({
  options,
  onControl,
}: {
  options: PlaybackOptions;
  onControl: (control: PlaybackControl) => void;
}) {
  return (
    <ControlRow label={t('settings.microphone.label')}>
      <div className="flex min-w-0 items-center gap-2">
        <Select
          value={options.selectedMicId ?? undefined}
          onValueChange={(deviceId) => onControl({ type: 'select-mic', deviceId })}
        >
          <SelectTrigger className="h-12 min-w-0 flex-1 text-sm">
            <SelectValue placeholder={t('settings.microphone.default')} />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {options.microphones.map((microphone) => (
                <SelectItem key={microphone.deviceId} value={microphone.deviceId}>
                  {microphone.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <Button
          variant="outline"
          className={TOGGLE_CLASS}
          aria-pressed={options.micEnabled}
          onClick={() => onControl({ type: 'toggle-mic' })}
        >
          {t(options.micEnabled ? 'playback.hud.micOff' : 'playback.hud.micOn')}
        </Button>
      </div>
    </ControlRow>
  );
}

type RemotePlaybackSettingsProps = {
  options: PlaybackOptions;
  onControl: (control: PlaybackControl) => void;
  /** Party guests share the room's sound and picture, not the microphones. */
  microphones?: boolean;
};

/**
 * Playback settings for the phone. Everything here is a request to the host's
 * playback surface, which owns the audio engine and persists the change.
 */
export function RemotePlaybackSettings({
  options,
  onControl,
  microphones = true,
}: RemotePlaybackSettingsProps) {
  const [open, setOpen] = useState(false);

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col">
      {/* Above the trigger so the panel unfolds towards the queue, away from
          the thumb reaching for the slider. */}
      {/* Scrolls instead of pushing the seek bar and action row off a short
          screen; the trigger stays put below it. */}
      <CollapsibleContent className="grid max-h-[45dvh] grid-cols-1 gap-4 overflow-x-hidden overflow-y-auto overscroll-contain pb-3">
        {options.guideAvailable ? <GuideControl options={options} onControl={onControl} /> : null}

        {microphones && !options.multiplayer ? (
          <MicControl options={options} onControl={onControl} />
        ) : null}

        {microphones ? (
          <ControlRow label={t('remote.queue.monitoring')}>
            <Button
              variant="outline"
              className={TOGGLE_CLASS}
              aria-pressed={options.micMonitorEnabled}
              onClick={() => onControl({ type: 'toggle-monitoring' })}
            >
              {t(options.micMonitorEnabled ? 'playback.hud.monitorOff' : 'playback.hud.monitorOn')}
            </Button>
          </ControlRow>
        ) : null}

        <OptionSelect
          label={t('playback.playbackHud.theme')}
          value={options.themeKey}
          options={options.themes}
          onSelect={(key) => onControl({ type: 'select-theme', key })}
        />

        <OptionSelect
          label={t('playback.playbackHud.flavor')}
          value={options.flavorKey}
          options={options.flavors}
          disabled={!options.flavorAvailable}
          onSelect={(key) => onControl({ type: 'select-flavor', key })}
        />

        <LyricsControls options={options} onControl={onControl} />
      </CollapsibleContent>

      <CollapsibleTrigger asChild>
        <Button
          variant="ghost"
          className="h-11 w-full justify-between px-3 text-sm text-muted-foreground"
          aria-expanded={open}
        >
          <span className="flex items-center gap-2">
            <SlidersHorizontalIcon className="size-4" aria-hidden="true" />
            {t('remote.queue.settings')}
          </span>
          <ChevronDownIcon
            className={cn('size-4 transition-transform', !open && 'rotate-180')}
            aria-hidden="true"
          />
        </Button>
      </CollapsibleTrigger>
    </Collapsible>
  );
}
