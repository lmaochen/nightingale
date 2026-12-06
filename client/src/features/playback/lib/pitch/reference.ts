import {
  MAX_PITCH_HZ,
  MIN_PITCH_HZ,
  PITCH_RMS_GATE,
  PITCH_WINDOW_SAMPLES,
  REFERENCE_CLARITY_THRESHOLD,
  REFERENCE_LOUD_RMS_QUANTILE,
  REFERENCE_LYRIC_LEAD_SEC,
  REFERENCE_LYRIC_TAIL_SEC,
  REFERENCE_MAX_STEP_SEMITONES,
  REFERENCE_MIN_RUN_SEC,
  REFERENCE_OCTAVE_CONTEXT_SEC,
  REFERENCE_RELATIVE_RMS_GATE,
} from './constants';
import { createPitchDetector, rms } from './detect';
import type { ReferencePitchTrack } from './state';
import { freqToSemitone } from './state';

type Frame = { rms: number; hz: number; clarity: number };

function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function measureFrames(channel: Float32Array, sampleRate: number, hop: number): Frame[] {
  const detector = createPitchDetector();
  const window = new Float32Array(PITCH_WINDOW_SAMPLES);
  const frames: Frame[] = [];

  for (let offset = 0; offset + PITCH_WINDOW_SAMPLES <= channel.length; offset += hop) {
    window.set(channel.subarray(offset, offset + PITCH_WINDOW_SAMPLES));
    const [hz, clarity] = detector.findPitch(window, sampleRate);
    frames.push({ rms: rms(window), hz, clarity });
  }
  return frames;
}

function rmsGate(frames: readonly Frame[]): number {
  if (frames.length === 0) {
    return PITCH_RMS_GATE;
  }
  const levels = frames.map((frame) => frame.rms).toSorted((a, b) => a - b);
  const loud = levels[Math.floor(levels.length * REFERENCE_LOUD_RMS_QUANTILE)];
  return Math.max(PITCH_RMS_GATE, loud * REFERENCE_RELATIVE_RMS_GATE);
}

function foldOctaveErrors(semitones: (number | null)[], contextFrames: number): void {
  const source = [...semitones];

  for (let index = 0; index < source.length; index++) {
    const semitone = source[index];
    if (semitone === null) {
      continue;
    }
    const nearby = source
      .slice(Math.max(0, index - contextFrames), index + contextFrames + 1)
      .filter((value) => value !== null);
    const offset = semitone - (median(nearby) ?? semitone);
    if (Math.abs(Math.abs(offset) - 12) < 2) {
      semitones[index] = semitone - Math.sign(offset) * 12;
    }
  }
}

function dropShortRuns(semitones: (number | null)[], minFrames: number): void {
  const source = [...semitones];
  let start = -1;

  for (let index = 0; index <= source.length; index++) {
    const semitone = index < source.length ? source[index] : null;
    const previous = index > 0 ? source[index - 1] : null;
    const continues =
      semitone !== null &&
      previous !== null &&
      Math.abs(semitone - previous) <= REFERENCE_MAX_STEP_SEMITONES;
    if (continues) {
      continue;
    }

    if (start >= 0 && index - start < minFrames) {
      semitones.fill(null, start, index);
    }
    start = semitone === null ? -1 : index;
  }
}

/**
 * Pitch of the guide vocal over the whole song, one value per analysis hop.
 *
 * A separated vocal stem still carries instrument bleed and breath noise, so
 * raw detections are cleaned: frames far quieter than the singing are
 * unvoiced, readings an octave off their surroundings are folded back, and
 * fragments too short to be a sung note are dropped.
 */
export function analyzeReferencePitches(vocals: AudioBuffer): ReferencePitchTrack {
  const sampleRate = vocals.sampleRate;
  const hop = PITCH_WINDOW_SAMPLES / 2;
  const intervalSec = hop / sampleRate;
  if (vocals.numberOfChannels === 0) {
    return { pitches: [], intervalSec, singableTime: 0, octaveAnchorSemitone: null };
  }

  const frames = measureFrames(vocals.getChannelData(0), sampleRate, hop);
  const gate = rmsGate(frames);
  const semitones = frames.map((frame) =>
    frame.rms >= gate &&
    frame.clarity >= REFERENCE_CLARITY_THRESHOLD &&
    frame.hz >= MIN_PITCH_HZ &&
    frame.hz <= MAX_PITCH_HZ
      ? freqToSemitone(frame.hz)
      : null,
  );
  foldOctaveErrors(semitones, Math.round(REFERENCE_OCTAVE_CONTEXT_SEC / intervalSec));
  dropShortRuns(semitones, Math.ceil(REFERENCE_MIN_RUN_SEC / intervalSec));

  const voiced = semitones.filter((semitone) => semitone !== null);
  return {
    pitches: semitones.map((semitone) =>
      semitone === null ? null : 440 * 2 ** ((semitone - 69) / 12),
    ),
    intervalSec,
    singableTime: voiced.length * intervalSec,
    octaveAnchorSemitone: median(voiced),
  };
}

export type SungSpan = { start: number; end: number };

/**
 * Keeps guide notes only around lyric lines. Outside them a vocal stem holds
 * instrument bleed at most, which would otherwise show up as notes to sing.
 * Without lyric lines the track is returned unchanged.
 */
export function keepSungSpans(
  track: ReferencePitchTrack,
  spans: readonly SungSpan[],
): ReferencePitchTrack {
  if (spans.length === 0) {
    return track;
  }

  const keep = track.pitches.map(() => false);
  for (const span of spans) {
    const first = Math.floor((span.start - REFERENCE_LYRIC_LEAD_SEC) / track.intervalSec) - 1;
    const last = Math.ceil((span.end + REFERENCE_LYRIC_TAIL_SEC) / track.intervalSec);
    keep.fill(true, Math.max(0, first), Math.min(keep.length, last + 1));
  }

  const pitches = track.pitches.map((pitch, index) => (keep[index] ? pitch : null));
  return {
    ...track,
    pitches,
    singableTime: pitches.filter((pitch) => pitch !== null).length * track.intervalSec,
  };
}

/** Guide pitch for the analysis window that starts at `timeSec`. */
export function referencePitchAt(track: ReferencePitchTrack, timeSec: number): number | null {
  return track.pitches[Math.floor(Math.max(0, timeSec) / track.intervalSec)] ?? null;
}
