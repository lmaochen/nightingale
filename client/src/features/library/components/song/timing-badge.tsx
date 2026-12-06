import { TimerOffIcon } from 'lucide-react';

import { t } from '@/i18n';
import type { Song } from '@/types/Song';

const UNSURE_TIMING_CONFIDENCE = 0.5;

export function TimingBadge({ song }: { song: Song }) {
  if (song.timing_confidence === null || song.timing_confidence >= UNSURE_TIMING_CONFIDENCE) {
    return null;
  }

  return (
    <span
      className="inline-grid size-5 shrink-0 place-items-center rounded-sm bg-amber-500/12 text-amber-600 ring-1 ring-amber-500/30 ring-inset dark:text-amber-400 dark:ring-amber-400/30"
      title={t('library.song.timingBadge.checkTiming')}
      aria-label={t('library.song.timingBadge.checkTiming')}
    >
      <TimerOffIcon className="size-3" aria-hidden="true" />
    </span>
  );
}
