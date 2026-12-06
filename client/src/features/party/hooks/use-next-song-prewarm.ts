import { useEffect } from 'react';

import { ensureMp3Stems } from '@/bridge/playback';
import { prewarmPlaybackAudio } from '@/features/playback/hooks/use-audio-player';
import { useConfig } from '@/shared/config/use-config';

const RETRY_DELAY_MS = 1500;
const MAX_ATTEMPTS = 8;

/**
 * Decodes the next queued song ahead of time so the hand-over between singers
 * is short. Stems may still be converting when a song is queued, so a failed
 * attempt is retried a few times before giving up until the queue changes.
 */
export function useNextSongPrewarm(fileHash: string | undefined): void {
  const { data: config } = useConfig();
  const enabled = config?.playback_warmup_cache_enabled ?? true;
  const sequential = config?.playback_performance_mode ?? false;

  useEffect(() => {
    if (!enabled || fileHash === undefined) {
      return undefined;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = (count: number) => {
      prewarmPlaybackAudio(fileHash, undefined, { sequential }).catch(() => {
        if (cancelled || count >= MAX_ATTEMPTS) {
          return;
        }
        timer = setTimeout(() => attempt(count + 1), RETRY_DELAY_MS);
      });
    };

    ensureMp3Stems(fileHash);
    attempt(1);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, fileHash, sequential]);
}
