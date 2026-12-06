import { INTRO_SKIP_LEAD_SEC } from '@/features/playback/utils/transcript-segments';
import { t } from '@/i18n';
import type { Segment } from '@/types/Transcript';

// Small timing leads keep lyric transitions visually in sync with the audio.
export const LYRICS_LEAD = 0.15;
export const WORD_HIGHLIGHT_LEAD = 0.25;
export const SEGMENT_LINGER = 0.5;
export const GAP_THRESHOLD_SEC = 3.5;
export const BUBBLE_COUNTDOWN_SEC = 3.0;
const GAP_SKIP_MIN_SAVED_SEC = 2;

/** Finds the displayed segment, using `hint` to skip already-passed entries. */
export function findCurrentSegment(segments: Segment[], time: number, hint: number): number {
  const start = hint < segments.length && time >= segments[hint].start - LYRICS_LEAD ? hint : 0;

  for (let i = start; i < segments.length; i++) {
    if (time >= segments[i].end + SEGMENT_LINGER) {
      const next = i + 1;

      // Keep a finished line through short pauses until the next line's lead-in.
      if (
        next < segments.length &&
        segments[next].start - segments[i].end < GAP_THRESHOLD_SEC &&
        time < segments[next].start - LYRICS_LEAD
      ) {
        return i;
      }

      continue;
    }

    const next = i + 1;
    if (next < segments.length && time >= segments[next].start - LYRICS_LEAD) {
      return next;
    }

    return i;
  }

  return Math.max(0, segments.length - 1);
}

export function computeLyricGapCaption(
  segments: Segment[],
  time: number,
  segIdx: number,
): string | null {
  const seg = segments.at(segIdx);
  if (!seg) {
    return null;
  }

  // Intro gaps do not get a HUD caption.
  if (segIdx === 0) {
    return null;
  }

  const gapBefore = seg.start - segments[segIdx - 1].end;
  const timeUntil = seg.start - time;
  const inGap = gapBefore >= GAP_THRESHOLD_SEC && timeUntil > 0;
  if (!inGap) {
    return null;
  }

  return t('playback.lyrics.nextIn', { seconds: Math.ceil(timeUntil) });
}

/**
 * Where skipping the current lyric gap lands: just ahead of the next line.
 * `null` outside a mid-song gap or when the next line is already close.
 */
export function lyricGapSkipTarget(segments: Segment[], time: number): number | null {
  const segIdx = findCurrentSegment(segments, time, 0);
  const seg = segments.at(segIdx);
  if (!seg || segIdx === 0 || seg.start - segments[segIdx - 1].end < GAP_THRESHOLD_SEC) {
    return null;
  }

  const target = seg.start - INTRO_SKIP_LEAD_SEC;
  return target - time >= GAP_SKIP_MIN_SAVED_SEC ? target : null;
}
