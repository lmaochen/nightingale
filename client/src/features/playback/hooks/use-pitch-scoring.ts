import { useEffect, useRef, useState } from 'react';

import type { TimeSubscriber } from '@/features/playback/hooks/use-audio-player';
import {
  DEFAULT_MIC_LATENCY_COMPENSATION_SEC,
  MAX_MIC_LATENCY_COMPENSATION_SEC,
  MIN_MIC_LATENCY_COMPENSATION_SEC,
} from '@/features/playback/lib/pitch/constants';
import {
  analyzeReferencePitches,
  keepSungSpans,
  referencePitchAt,
  type SungSpan,
} from '@/features/playback/lib/pitch/reference';
import type { PitchSeries, ReferencePitchTrack } from '@/features/playback/lib/pitch/state';
import {
  PitchScoring,
  PitchStateBuffer,
  pitchSimilarity,
} from '@/features/playback/lib/pitch/state';
import { useLatestRef } from '@/shared/hooks/use-latest-ref';

export type PitchScoringSource = {
  isReady: boolean;
  duration: number;
  getReferenceBuffer: () => AudioBuffer | null;
  /** Lyric lines of the song; the guide only shows notes around them. */
  sungSpans: readonly SungSpan[];
  /** Score singing at the right time and ignore how close the pitch is. */
  rhythmScoring: boolean;
  subscribe: (fn: TimeSubscriber) => () => void;
};

export function usePitchScoring(
  {
    isReady,
    duration,
    getReferenceBuffer,
    sungSpans,
    rhythmScoring,
    subscribe,
  }: PitchScoringSource,
  micPitch: number | null,
  latencyCompensationSec = DEFAULT_MIC_LATENCY_COMPENSATION_SEC,
) {
  const bufferRef = useRef(new PitchStateBuffer());
  const scoringRef = useRef(new PitchScoring(1));
  const referenceTrackRef = useRef<ReferencePitchTrack | null>(null);
  const micPitchRef = useLatestRef(micPitch);
  const latencyRef = useLatestRef(
    Math.min(
      MAX_MIC_LATENCY_COMPENSATION_SEC,
      Math.max(MIN_MIC_LATENCY_COMPENSATION_SEC, latencyCompensationSec),
    ),
  );
  const [series, setSeries] = useState<PitchSeries>({
    refPitches: [],
    userPitches: [],
    displaySemitones: [],
    similarities: [],
    times: [],
    referenceTrack: null,
    referenceTime: 0,
    currentTime: 0,
  });
  const [score, setScore] = useState(0);

  useEffect(() => {
    if (!isReady || duration <= 0) {
      return;
    }
    bufferRef.current.reset();

    const reference = getReferenceBuffer();
    const track = reference ? keepSungSpans(analyzeReferencePitches(reference), sungSpans) : null;
    bufferRef.current.setOctaveAnchor(track?.octaveAnchorSemitone ?? null);
    referenceTrackRef.current = track;
    scoringRef.current = new PitchScoring(track?.singableTime ?? duration);

    setSeries(bufferRef.current.snapshot());
    setScore(0);
  }, [isReady, duration, getReferenceBuffer, sungSpans]);

  useEffect(() => {
    if (!isReady) {
      return undefined;
    }

    const run = (t: number) => {
      const track = referenceTrackRef.current;
      const mp = micPitchRef.current;
      const referenceTime = Math.max(0, t - latencyRef.current);
      const refHz = track ? referencePitchAt(track, referenceTime) : null;
      const matched = refHz !== null && mp !== null;
      const closeness = matched && !rhythmScoring ? pitchSimilarity(refHz, mp) : 1;
      const sim = matched ? closeness : 0;

      bufferRef.current.tryPush(refHz, mp, sim, t);
      scoringRef.current.accumulate(t, refHz, mp, sim);

      const snapshot = bufferRef.current.snapshot();
      snapshot.referenceTrack = track;
      snapshot.referenceTime = referenceTime;
      snapshot.currentTime = t;
      setSeries(snapshot);
      setScore(scoringRef.current.score());
    };

    return subscribe(run);
  }, [isReady, latencyRef, micPitchRef, rhythmScoring, subscribe]);

  return { series, score };
}
