/**
 * Loads the transcript for the current track and normalizes segments for display.
 */

import { useEffect, useState } from 'react';

import { loadTranscript } from '@/bridge/playback';
import { splitLongSegments } from '@/features/playback/utils/transcript-segments';
import type { Segment } from '@/types/Transcript';

export function usePlaybackTranscript(fileHash: string) {
  const [segments, setSegments] = useState<Segment[]>([]);
  const [transcriptSource, setTranscriptSource] = useState('generated');

  useEffect(() => {
    let cancelled = false;

    const loadWithRetry = (attempt: number) => {
      void loadTranscript(fileHash)
        .then((transcript) => {
          if (cancelled) {
            return;
          }
          setSegments(splitLongSegments(transcript.segments));
          setTranscriptSource(transcript.source ?? 'generated');
        })
        .catch(() => {
          if (cancelled) {
            return;
          }
          if (attempt >= 7) {
            setSegments([]);
            setTranscriptSource('generated');
            return;
          }
          window.setTimeout(() => {
            loadWithRetry(attempt + 1);
          }, 750);
        });
    };

    loadWithRetry(0);
    return () => {
      cancelled = true;
    };
  }, [fileHash]);

  return { segments, transcriptSource };
}
