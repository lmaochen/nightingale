import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  PerformanceTracker,
  type PerformanceBreakdown,
  type PerformanceProgress,
} from '@/features/playback/lib/performance';
import {
  usePlaybackMicState,
  usePlaybackTransportActions,
  type PlaybackPlayerMicState,
} from '@/features/playback/providers';
import { useLatestRef } from '@/shared/hooks/use-latest-ref';
import type { Segment } from '@/types/Transcript';

type TrackedPlayer = { tracker: PerformanceTracker; lastSampleTime: number | null };

export type PerformanceTracking = {
  /** Line ratings and streaks so far, by player id. */
  progress: ReadonlyMap<string, PerformanceProgress>;
  breakdownFor: (playerId: string) => PerformanceBreakdown | null;
};

/** Hands the player's newest pitch sample to their tracker; true when a line was rated. */
function feed(entry: TrackedPlayer, player: PlaybackPlayerMicState): boolean {
  const { series } = player;
  const sampleTime = series.times.at(-1);
  if (!player.micReady || sampleTime === undefined || entry.lastSampleTime === sampleTime) {
    return false;
  }
  entry.lastSampleTime = sampleTime;

  const before = entry.tracker.progress();
  entry.tracker.push({
    time: sampleTime - (series.currentTime - series.referenceTime),
    referenceVoiced: (series.refPitches.at(-1) ?? null) !== null,
    singerVoiced: (series.userPitches.at(-1) ?? null) !== null,
    similarity: series.similarities.at(-1) ?? 0,
  });
  return entry.tracker.progress() !== before;
}

const NO_PROGRESS: ReadonlyMap<string, PerformanceProgress> = new Map();

/** Rates each singer line by line while the song plays. Idle when disabled. */
export function usePerformanceTracking(
  segments: readonly Segment[],
  enabled: boolean,
): PerformanceTracking {
  const { players } = usePlaybackMicState();
  const { subscribe } = usePlaybackTransportActions();
  const playersRef = useLatestRef(players);
  const trackedRef = useRef(new Map<string, TrackedPlayer>());
  const [progress, setProgress] = useState(NO_PROGRESS);
  const lines = useMemo(
    () => segments.map(({ start, end, text }) => ({ start, end, text })),
    [segments],
  );

  useEffect(() => {
    if (!enabled || lines.length === 0) {
      return undefined;
    }
    const tracked = new Map<string, TrackedPlayer>();
    trackedRef.current = tracked;

    const unsubscribe = subscribe(() => {
      let changed = false;

      for (const player of playersRef.current) {
        const entry = tracked.get(player.id) ?? {
          tracker: new PerformanceTracker(lines),
          lastSampleTime: null,
        };
        tracked.set(player.id, entry);
        changed = feed(entry, player) || changed;
      }

      if (changed) {
        setProgress(new Map([...tracked].map(([id, entry]) => [id, entry.tracker.progress()])));
      }
    });

    return () => {
      unsubscribe();
      tracked.clear();
      setProgress(NO_PROGRESS);
    };
  }, [enabled, lines, playersRef, subscribe]);

  const breakdownFor = useCallback(
    (playerId: string) => trackedRef.current.get(playerId)?.tracker.breakdown() ?? null,
    [],
  );

  return { progress, breakdownFor };
}
