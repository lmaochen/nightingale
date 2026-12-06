import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import successSoundUrl from '@/assets/sounds/success.mp3';
import type { PlaybackPlayer } from '@/bridge/playback-session';
import { addScore, addSingerScore } from '@/bridge/profile';
import {
  usePlaybackQueueQuery,
  useStartNextPlaybackQueueSong,
} from '@/features/playback-queue/use-playback-queue';
import type { PerformanceBreakdown } from '@/features/playback/lib/performance';
import {
  usePlaybackMicState,
  usePlaybackTranscriptActions,
  usePlaybackTranscriptState,
  usePlaybackTransportActions,
  usePlaybackTransportState,
} from '@/features/playback/providers';
import { useProfiles } from '@/features/profiles/queries/use-profiles';
import { t } from '@/i18n';
import { useLatestRef } from '@/shared/hooks/use-latest-ref';
import { defaultPlayerColor, type PlayerColor } from '@/shared/player-colors';
import { PROFILES } from '@/shared/query-keys';
import type { ScoreRecord } from '@/types/ScoreRecord';
import type { Song } from '@/types/Song';

export type PlaybackPlayerResult = {
  id: string;
  profile: string | null;
  color: PlayerColor;
  score: number;
  breakdown: PerformanceBreakdown | null;
};

type BreakdownFor = (playerId: string) => PerformanceBreakdown | null;

type FinalResultsInput = {
  multiplayer: boolean;
  players: ReturnType<typeof usePlaybackMicState>['players'];
  activeProfile: string | null;
  soloScore: number;
  breakdownFor: BreakdownFor;
};

function buildFinalResults(input: FinalResultsInput): PlaybackPlayerResult[] {
  if (!input.multiplayer) {
    return [
      {
        id: 'solo',
        profile: input.activeProfile,
        color: defaultPlayerColor(0),
        score: input.soloScore,
        breakdown: input.breakdownFor('solo'),
      },
    ];
  }
  return input.players.map((player) => ({
    id: player.id,
    profile: player.profile,
    color: player.color,
    score: player.rawScore,
    breakdown: input.breakdownFor(player.id),
  }));
}

function finishReady(
  isFinished: boolean,
  skipOutroPending: boolean,
  profilesLoading: boolean,
  alreadyHandled: boolean,
): boolean {
  return (isFinished || skipOutroPending) && !profilesLoading && !alreadyHandled;
}

/** How a song started by the party booth ends. */
export type BoothResult = {
  /** The guest whose turn it was, when the song came from a guest. */
  singer: string | undefined;
  showResults: boolean;
};

/**
 * The booth announces the next singer itself, so a song it started hands the
 * screen back: straight away, or after a short look at the results.
 */
function finishPlan(
  boothShowsResults: boolean | undefined,
  alwaysShown: boolean,
  scored: boolean,
): { save: boolean; show: boolean } {
  if (boothShowsResults === undefined) {
    const show = alwaysShown || scored;
    return { save: show, show };
  }
  return { save: scored, show: boothShowsResults && scored };
}

function saveScore(fileHash: string, result: PlaybackPlayerResult, singer: string | undefined) {
  if (singer !== undefined) {
    return [addSingerScore(fileHash, result.score, singer)];
  }
  return result.profile === null ? [] : [addScore(fileHash, result.score, result.profile)];
}

export type PlaybackResult = {
  open: boolean;
  results: PlaybackPlayerResult[];
  scores: ScoreRecord[];
  nextPending: boolean;
  onBack: () => void;
  onNext?: (players?: readonly PlaybackPlayer[]) => void;
  /** Starts the next waiting song, whether or not this one came from the queue. */
  skipToNext?: () => void;
  /** The results hand the screen back on their own instead of waiting for input. */
  autoExit: boolean;
};

export function usePlaybackResult(
  song: Song,
  queuePlayback: boolean,
  players: readonly PlaybackPlayer[],
  booth: BoothResult | null,
  breakdownFor: BreakdownFor,
): PlaybackResult {
  const fileHash = song.file_hash;
  const queryClient = useQueryClient();
  const { data: profileData, isLoading: profilesLoading } = useProfiles();
  const { data: entries = [] } = usePlaybackQueueQuery();
  const { isPreparing, playNext } = useStartNextPlaybackQueueSong(entries, {
    booth: booth !== null,
  });
  const boothSinger = booth?.singer;
  const boothShowsResults = booth?.showResults;

  const { isFinished, masterVolume } = usePlaybackTransportState();
  const { handleExit } = usePlaybackTransportActions();
  const { rawScore, players: micPlayers, multiplayer } = usePlaybackMicState();
  const { skipOutroPending } = usePlaybackTranscriptState();
  const { clearSkipOutroPending } = usePlaybackTranscriptActions();

  const [showResult, setShowResult] = useState(false);
  const [results, setResults] = useState<PlaybackPlayerResult[]>([]);
  const micPlayersRef = useLatestRef(micPlayers);
  const scoreRef = useLatestRef(rawScore);
  const breakdownForRef = useLatestRef(breakdownFor);
  const masterVolumeRef = useLatestRef(masterVolume);
  const finishHandledRef = useRef(false);

  useEffect(() => {
    if (!finishReady(isFinished, skipOutroPending, profilesLoading, finishHandledRef.current)) {
      return;
    }

    finishHandledRef.current = true;
    clearSkipOutroPending();

    const singer = multiplayer ? undefined : boothSinger;

    const finalResults = buildFinalResults({
      multiplayer,
      players: micPlayersRef.current,
      activeProfile: singer ?? profileData?.active ?? null,
      soloScore: scoreRef.current,
      breakdownFor: breakdownForRef.current,
    });
    const scored = finalResults.some((result) => result.score > 0);
    const showResults = () => {
      setResults(finalResults.toSorted((left, right) => right.score - left.score));
      setShowResult(true);
    };

    const plan = finishPlan(boothShowsResults, multiplayer || queuePlayback, scored);

    if (!plan.save) {
      handleExit();
      return;
    }

    void (async () => {
      try {
        await Promise.all(finalResults.flatMap((result) => saveScore(fileHash, result, singer)));
        if (singer !== undefined || finalResults.some((result) => result.profile !== null)) {
          await queryClient.invalidateQueries({ queryKey: PROFILES });
        }
      } catch (error) {
        toast.error(
          t('playback.usePlaybackResult.couldNotSaveScore', {
            value1: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      if (plan.show) {
        showResults();
      } else {
        handleExit();
      }
    })();
  }, [
    boothShowsResults,
    boothSinger,
    breakdownForRef,
    clearSkipOutroPending,
    fileHash,
    handleExit,
    isFinished,
    micPlayersRef,
    multiplayer,
    profileData?.active,
    profilesLoading,
    queryClient,
    queuePlayback,
    scoreRef,
    skipOutroPending,
  ]);

  useEffect(() => {
    if (!showResult) {
      return undefined;
    }

    const audioElement = new Audio(successSoundUrl);
    audioElement.volume = masterVolumeRef.current;
    void audioElement.play().catch(() => {});

    return () => {
      audioElement.pause();
      audioElement.src = '';
    };
  }, [showResult, masterVolumeRef]);

  const onBack = useCallback(() => {
    setShowResult(false);
    handleExit();
  }, [handleExit]);
  const onNext = useCallback(
    (nextPlayers: readonly PlaybackPlayer[] = players) => playNext([...nextPlayers]),
    [playNext, players],
  );
  const hasNext = queuePlayback && entries.length > 0;

  return {
    open: showResult,
    results,
    scores: profileData?.scores ?? [],
    nextPending: isPreparing,
    onBack,
    onNext: hasNext ? onNext : undefined,
    skipToNext: entries.length > 0 ? onNext : undefined,
    autoExit: booth !== null,
  };
}
