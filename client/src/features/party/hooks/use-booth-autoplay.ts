import { useCallback, useState } from 'react';

import type { PlaybackQueueEntry } from '@/bridge/playback-queue';
import { usePlaybackStatusQuery } from '@/features/party/queries/use-party';
import {
  usePlaybackQueueQuery,
  useStartNextPlaybackQueueSong,
} from '@/features/playback-queue/use-playback-queue';

export type BoothStage =
  /** A song is on the playback surface (a separate playback window). */
  | { kind: 'playing' }
  | { kind: 'empty' }
  | { kind: 'starting'; entry: PlaybackQueueEntry }
  /** Counting down to the next singer. */
  | { kind: 'next'; entry: PlaybackQueueEntry }
  /** The next song is waiting for the host: autoplay was paused or a start failed. */
  | { kind: 'held'; entry: PlaybackQueueEntry };

function nextKind(preparing: boolean, held: boolean): 'starting' | 'held' | 'next' {
  if (preparing) {
    return 'starting';
  }

  return held ? 'held' : 'next';
}

/**
 * Keeps the party moving: whenever the booth is idle and a song is waiting, it
 * is offered with a countdown and then started. A song that fails to start
 * holds the booth instead of being retried in a loop.
 */
export function useBoothAutoplay() {
  const { data: entries = [] } = usePlaybackQueueQuery();
  const { data: status } = usePlaybackStatusQuery();
  const [held, setHeld] = useState(false);
  const hold = useCallback(() => setHeld(true), []);
  const { playNext, isPreparing } = useStartNextPlaybackQueueSong(entries, {
    booth: true,
    onFailed: hold,
  });
  const entry = entries.at(0);

  // Until the host says whether a song is up, nothing is offered or started.
  let stage: BoothStage = { kind: 'empty' };
  if (status?.active === true) {
    stage = { kind: 'playing' };
  } else if (status !== undefined && entry !== undefined) {
    stage = { kind: nextKind(isPreparing, held), entry };
  }

  const start = useCallback(() => {
    setHeld(false);
    playNext();
  }, [playNext]);
  const resume = useCallback(() => setHeld(false), []);

  return { stage, entries, start, hold, resume };
}
