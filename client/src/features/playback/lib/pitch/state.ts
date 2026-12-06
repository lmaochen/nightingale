import { PITCH_BUFFER_SIZE, PUSH_INTERVAL_SEC, SEMITONE_TOLERANCE, SMOOTHING } from './constants';

export type ReferencePitchTrack = {
  pitches: (number | null)[];
  intervalSec: number;
  singableTime: number;
  octaveAnchorSemitone: number | null;
};

export type PitchSeries = {
  refPitches: (number | null)[];
  userPitches: (number | null)[];
  displaySemitones: (number | null)[];
  similarities: number[];
  times: number[];
  referenceTrack: ReferencePitchTrack | null;
  referenceTime: number;
  currentTime: number;
};

export function freqToSemitone(hz: number): number {
  return 12 * Math.log2(hz / 440) + 69;
}

export function pitchSimilarity(refHz: number, userHz: number): number {
  const refSemi = freqToSemitone(refHz);
  const userSemi = freqToSemitone(userHz);
  let diff = Math.abs(refSemi - userSemi) % 12;
  if (diff > 6) {
    diff = 12 - diff;
  }
  return Math.max(0, 1 - diff / SEMITONE_TOLERANCE);
}

function ema(prev: number | null | undefined, current: number | null | undefined): number | null {
  if (current === null || current === undefined) {
    return null;
  }
  if (prev === null || prev === undefined) {
    return current;
  }
  return prev * SMOOTHING + current * (1 - SMOOTHING);
}

function snapToRefOctave(refSemi: number, userSemi: number): number {
  const d = userSemi - refSemi;
  const octaveOffset = Math.round(d / 12) * 12;
  return userSemi - octaveOffset;
}

export class PitchStateBuffer {
  refPitches: (number | null)[] = [];
  userPitches: (number | null)[] = [];
  displaySemitones: (number | null)[] = [];
  similarities: number[] = [];
  private smoothedRef: number | null = null;
  private smoothedUser: number | null = null;
  private times: number[] = [];
  private octaveAnchorSemitone: number | null = null;
  private lastPushTime = 0;

  setOctaveAnchor(semitone: number | null): void {
    this.octaveAnchorSemitone = semitone;
  }

  private displayPitch(): number | null {
    if (this.smoothedUser === null) {
      return null;
    }

    const userSemitone = freqToSemitone(this.smoothedUser);
    const refSemitone =
      this.smoothedRef !== null ? freqToSemitone(this.smoothedRef) : this.octaveAnchorSemitone;
    return refSemitone === null ? userSemitone : snapToRefOctave(refSemitone, userSemitone);
  }

  private rewind(time: number): void {
    while (this.times.length > 0 && this.times[this.times.length - 1] > time) {
      this.times.pop();
      this.refPitches.pop();
      this.userPitches.pop();
      this.displaySemitones.pop();
      this.similarities.pop();
    }
    this.smoothedRef = this.refPitches.at(-1) ?? null;
    this.smoothedUser = this.userPitches.at(-1) ?? null;
    this.lastPushTime = this.times.at(-1) ?? time - PUSH_INTERVAL_SEC;
  }

  tryPush(
    refPitch: number | null,
    userPitch: number | null,
    similarity: number,
    time: number,
  ): void {
    if (time < this.lastPushTime) {
      this.rewind(time);
    }

    this.smoothedRef = ema(this.smoothedRef, refPitch);
    this.smoothedUser = ema(this.smoothedUser, userPitch);

    if (time - this.lastPushTime < PUSH_INTERVAL_SEC) {
      return;
    }
    this.lastPushTime = time;

    if (this.refPitches.length >= PITCH_BUFFER_SIZE) {
      this.times.shift();
      this.refPitches.shift();
      this.userPitches.shift();
      this.displaySemitones.shift();
      this.similarities.shift();
    }
    this.times.push(time);
    this.refPitches.push(this.smoothedRef);
    this.userPitches.push(this.smoothedUser);
    this.displaySemitones.push(this.displayPitch());
    this.similarities.push(similarity);
  }

  snapshot(): PitchSeries {
    return {
      refPitches: [...this.refPitches],
      userPitches: [...this.userPitches],
      displaySemitones: [...this.displaySemitones],
      similarities: [...this.similarities],
      times: [...this.times],
      referenceTrack: null,
      referenceTime: this.times.at(-1) ?? 0,
      currentTime: this.times.at(-1) ?? 0,
    };
  }

  reset(): void {
    this.refPitches = [];
    this.userPitches = [];
    this.displaySemitones = [];
    this.similarities = [];
    this.times = [];
    this.smoothedRef = null;
    this.smoothedUser = null;
    this.octaveAnchorSemitone = null;
    this.lastPushTime = 0;
  }
}

export class PitchScoring {
  totalSingable: number;
  earned = 0;
  lastTime = 0;
  private readonly contributions: { start: number; end: number; earned: number }[] = [];

  constructor(totalSingable: number) {
    this.totalSingable = Math.max(0.5, totalSingable);
  }

  private rewind(currentTime: number): void {
    while (
      this.contributions.length > 0 &&
      this.contributions[this.contributions.length - 1].start >= currentTime
    ) {
      this.earned -= this.contributions.pop()?.earned ?? 0;
    }

    const contribution = this.contributions.at(-1);
    if (contribution && contribution.end > currentTime) {
      const kept =
        contribution.earned *
        ((currentTime - contribution.start) / (contribution.end - contribution.start));
      this.earned -= contribution.earned - kept;
      contribution.end = currentTime;
      contribution.earned = kept;
    }
    this.lastTime = currentTime;
  }

  accumulate(
    currentTime: number,
    refPitch: number | null,
    userPitch: number | null,
    similarity: number,
  ): void {
    if (currentTime < this.lastTime) {
      this.rewind(currentTime);
    }

    const dt = Math.min(0.1, Math.max(0, currentTime - this.lastTime));
    this.lastTime = currentTime;
    if (refPitch !== null && userPitch !== null && dt > 0) {
      const earned = similarity * dt;
      this.earned += earned;
      this.contributions.push({ start: currentTime - dt, end: currentTime, earned });
    }
  }

  score(): number {
    return Math.round(Math.min(1000, Math.max(0, (this.earned / this.totalSingable) * 1000)));
  }
}
