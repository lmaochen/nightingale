export type LineRating = 'perfect' | 'great' | 'ok' | 'miss';

export type PerformanceLine = { start: number; end: number; text: string };

export type LineResult = { line: number; rating: LineRating; accuracy: number };

export type PerformanceSample = {
  /** Song time the singer's voice belongs to, in seconds. */
  time: number;
  referenceVoiced: boolean;
  singerVoiced: boolean;
  /** 0–1 closeness of the singer to the guide for this sample. */
  similarity: number;
};

export type PerformanceProgress = {
  lastLine: LineResult | null;
  streak: number;
  bestStreak: number;
};

export type PerformanceBreakdown = {
  /** Share of the sung time that was on the guide's pitch, 0–1. */
  accuracy: number;
  /** Share of the guide's sung time the singer was singing, 0–1. */
  coverage: number;
  bestStreak: number;
  bestLine: string | null;
  weakestLine: string | null;
};

const MAX_SAMPLE_GAP_SEC = 0.1;
// Lines with less guide singing than this are too short to judge fairly.
const MIN_RATED_LINE_SEC = 0.5;
const RATING_THRESHOLDS: readonly (readonly [LineRating, number])[] = [
  ['perfect', 0.75],
  ['great', 0.55],
  ['ok', 0.3],
];

const EMPTY_PROGRESS: PerformanceProgress = { lastLine: null, streak: 0, bestStreak: 0 };

function ratingFor(accuracy: number): LineRating {
  return RATING_THRESHOLDS.find(([, minimum]) => accuracy >= minimum)?.[0] ?? 'miss';
}

const keepsStreak = (rating: LineRating): boolean => rating === 'perfect' || rating === 'great';

type Tally = { singable: number; sung: number; earned: number };

const emptyTally = (): Tally => ({ singable: 0, sung: 0, earned: 0 });

/**
 * Follows one singer through a song and rates each lyric line once the song
 * has moved past it. Seeking backwards forgets everything after the new
 * position, matching how the score itself rewinds.
 */
export class PerformanceTracker {
  private readonly lines: readonly PerformanceLine[];
  private readonly tallies = new Map<number, Tally>();
  private results: LineResult[] = [];
  private progressValue = EMPTY_PROGRESS;
  private lastTime: number | null = null;

  constructor(lines: readonly PerformanceLine[]) {
    this.lines = lines;
  }

  push(sample: PerformanceSample): void {
    const previous = this.lastTime;
    if (previous !== null && sample.time < previous) {
      this.rewind(sample.time);
    }
    const elapsed =
      previous === null || sample.time < previous
        ? 0
        : Math.min(MAX_SAMPLE_GAP_SEC, sample.time - previous);
    this.lastTime = sample.time;

    const line = this.lineAt(sample.time);
    if (line !== null && sample.referenceVoiced && elapsed > 0) {
      const tally = this.tallies.get(line) ?? emptyTally();
      tally.singable += elapsed;
      if (sample.singerVoiced) {
        tally.sung += elapsed;
        tally.earned += elapsed * sample.similarity;
      }
      this.tallies.set(line, tally);
    }
    this.rateFinishedLines(sample.time);
  }

  progress(): PerformanceProgress {
    return this.progressValue;
  }

  breakdown(): PerformanceBreakdown {
    const total = emptyTally();
    for (const tally of this.tallies.values()) {
      total.singable += tally.singable;
      total.sung += tally.sung;
      total.earned += tally.earned;
    }
    const ranked = this.results.toSorted((a, b) => b.accuracy - a.accuracy);
    const best = ranked.at(0);
    const weakest = ranked.at(-1);

    return {
      accuracy: total.sung > 0 ? total.earned / total.sung : 0,
      coverage: total.singable > 0 ? total.sung / total.singable : 0,
      bestStreak: this.progressValue.bestStreak,
      bestLine: best === undefined ? null : this.lines[best.line].text,
      weakestLine: weakest === undefined || weakest === best ? null : this.lines[weakest.line].text,
    };
  }

  private lineAt(time: number): number | null {
    const index = this.lines.findIndex((line) => time >= line.start && time < line.end);
    return index < 0 ? null : index;
  }

  private rateFinishedLines(time: number): void {
    const rated = new Set(this.results.map((result) => result.line));
    const finished = [...this.tallies.entries()]
      .filter(([line]) => !rated.has(line) && this.lines[line].end <= time)
      .toSorted(([a], [b]) => a - b);

    for (const [line, tally] of finished) {
      if (tally.singable < MIN_RATED_LINE_SEC) {
        this.tallies.delete(line);
        continue;
      }
      const accuracy = tally.earned / tally.singable;
      this.addResult({ line, rating: ratingFor(accuracy), accuracy });
    }
  }

  private addResult(result: LineResult): void {
    this.results.push(result);
    const streak = keepsStreak(result.rating) ? this.progressValue.streak + 1 : 0;
    this.progressValue = {
      lastLine: result,
      streak,
      bestStreak: Math.max(this.progressValue.bestStreak, streak),
    };
  }

  private rewind(time: number): void {
    for (const line of this.tallies.keys()) {
      if (this.lines[line].end > time) {
        this.tallies.delete(line);
      }
    }
    const kept = this.results.filter((result) => this.lines[result.line].end <= time);
    this.results = [];
    this.progressValue = EMPTY_PROGRESS;
    for (const result of kept) {
      this.addResult(result);
    }
    this.progressValue = { ...this.progressValue, lastLine: null };
  }
}
