import { AlignCenterHorizontalIcon, AlignCenterVerticalIcon, TypeIcon } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useState } from 'react';

import { usePlaybackConfigPersist } from '@/features/playback/hooks/use-playback-config-persist';
import {
  clampPlaybackScale,
  PLAYBACK_SCALE_MAX,
  PLAYBACK_SCALE_MIN,
} from '@/features/playback/lib/display-scale';
import {
  LYRICS_HORIZONTAL_POSITIONS,
  LYRICS_VERTICAL_POSITIONS,
  PLAYBACK_SCALE_STEP,
  type SettingsOption,
} from '@/features/settings/components/constants';
import { t } from '@/i18n';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/shared/components/ui/select';
import type { AppConfig } from '@/types/AppConfig';

import { HudSetting, HudSettingValue } from './playback-hud-setting';

const PERCENT = 100;
const SELECT_CLASS =
  'w-full border-white/25 bg-white/10 text-white/80 hover:bg-white/15 [&_svg]:text-white/50';

function LyricsSizeSlider({
  scale,
  expanded,
  onCommit,
}: {
  scale: number;
  expanded: boolean;
  onCommit: (scale: number) => void;
}) {
  const [draft, setDraft] = useState<{ percent: number; base: number } | null>(null);
  const savedPercent = Math.round(scale * PERCENT);
  const percent = draft !== null && draft.base === scale ? draft.percent : savedPercent;
  const label = t('settings.lyricsScale');
  const commit = (value: string) => {
    const next = Number(value) / PERCENT;
    if (next !== scale) {
      onCommit(next);
    }
  };

  return (
    <HudSetting
      icon={TypeIcon}
      label={label}
      trailing={<HudSettingValue>{percent}%</HudSettingValue>}
    >
      {expanded && (
        <input
          type="range"
          min={PLAYBACK_SCALE_MIN * PERCENT}
          max={PLAYBACK_SCALE_MAX * PERCENT}
          step={PLAYBACK_SCALE_STEP * PERCENT}
          value={percent}
          aria-label={label}
          aria-valuetext={`${percent}%`}
          onInput={(event) => setDraft({ percent: Number(event.currentTarget.value), base: scale })}
          onPointerUp={(event) => commit(event.currentTarget.value)}
          onPointerCancel={(event) => commit(event.currentTarget.value)}
          onKeyUp={(event) => commit(event.currentTarget.value)}
          onBlur={(event) => commit(event.currentTarget.value)}
          className="seek-slider block h-[14px] w-full cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#f3ead7] [@media(any-pointer:coarse)]:h-[24px]"
        />
      )}
    </HudSetting>
  );
}

function PositionSelect({
  icon,
  label,
  value,
  options,
  onSelect,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  options: readonly SettingsOption[];
  onSelect: (value: string) => void;
}) {
  return (
    <HudSetting icon={icon} label={label}>
      <Select value={value} onValueChange={onSelect}>
        <SelectTrigger size="sm" aria-label={label} className={SELECT_CLASS}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {t(option.label)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </HudSetting>
  );
}

export function PlaybackLyricsControl({
  config,
  expanded,
}: {
  config: AppConfig | null;
  expanded: boolean;
}) {
  const persistConfig = usePlaybackConfigPersist(config);

  return (
    <>
      <LyricsSizeSlider
        scale={clampPlaybackScale(config?.lyrics_scale ?? config?.lyrics_font_scale)}
        expanded={expanded}
        onCommit={(scale) => persistConfig({ lyrics_scale: clampPlaybackScale(scale) })}
      />
      {expanded && (
        <>
          <PositionSelect
            icon={AlignCenterHorizontalIcon}
            label={t('settings.lyricsVerticalPosition')}
            value={config?.lyrics_vertical_position ?? 'bottom'}
            options={LYRICS_VERTICAL_POSITIONS}
            onSelect={(value) => persistConfig({ lyrics_vertical_position: value })}
          />
          <PositionSelect
            icon={AlignCenterVerticalIcon}
            label={t('settings.lyricsHorizontalPosition')}
            value={config?.lyrics_horizontal_position ?? 'center'}
            options={LYRICS_HORIZONTAL_POSITIONS}
            onSelect={(value) => persistConfig({ lyrics_horizontal_position: value })}
          />
        </>
      )}
    </>
  );
}
