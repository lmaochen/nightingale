import type { LineRating, PerformanceProgress } from '@/features/playback/lib/performance';
import type { PlaybackPlayerMicState } from '@/features/playback/providers';
import { t, useTranslation } from '@/i18n';
import { playerColorOption } from '@/shared/player-colors';
import { cn } from '@/shared/utils/cn';

type LineFeedbackProps = {
  players: readonly PlaybackPlayerMicState[];
  progress: ReadonlyMap<string, PerformanceProgress>;
  multiplayer: boolean;
};

const ratingClass: Record<LineRating, string> = {
  perfect: 'text-emerald-300',
  great: 'text-sky-300',
  ok: 'text-amber-200',
  miss: 'text-white/60',
};

const ratingLabel: Record<LineRating, () => string> = {
  perfect: () => t('playback.lineFeedback.perfect'),
  great: () => t('playback.lineFeedback.great'),
  ok: () => t('playback.lineFeedback.ok'),
  miss: () => t('playback.lineFeedback.miss'),
};

/** How the line that just ended went, and the running streak of good lines. */
export function LineFeedback({ players, progress, multiplayer }: LineFeedbackProps) {
  useTranslation();

  return (
    <div className="flex h-8 shrink-0 items-center justify-center gap-2" aria-live="off">
      {players.map((player) => {
        const state = progress.get(player.id);
        const last = state?.lastLine;
        if (state === undefined || last === null || last === undefined) {
          return null;
        }

        return (
          <p
            key={`${player.id}-${last.line}`}
            className={cn(
              'flex items-center gap-1.5 rounded-md bg-black/45 px-2.5 py-1 text-sm font-semibold',
              'animate-out fade-out-0 fill-mode-forwards delay-1000 duration-700 motion-reduce:animate-none',
              ratingClass[last.rating],
            )}
          >
            {multiplayer ? (
              <span
                className={cn('size-2 rounded-full', playerColorOption(player.color).className)}
                aria-hidden="true"
              />
            ) : null}
            {ratingLabel[last.rating]()}
            {state.streak >= 2 ? (
              <span className="text-white tabular-nums">
                {t('playback.lineFeedback.streak', { count: state.streak })}
              </span>
            ) : null}
          </p>
        );
      })}
    </div>
  );
}
