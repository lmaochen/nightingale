import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';

import { addPartyQueueEntry, partyErrorCode } from '@/bridge/party';
import {
  isSongRequestActive,
  type RequestTrack,
  type SongRequestJob,
} from '@/bridge/song-requests';
import { loadAnalysisQueue, loadSongs } from '@/bridge/songs';
import { useSongRequestQueue } from '@/features/song-requests/queries/use-song-request-queue';
import { ANALYSIS_QUEUE, PLAYBACK_QUEUE, SONGS } from '@/shared/query-keys';
import type { QueuedStatus } from '@/types/QueuedStatus';
import type { Song } from '@/types/Song';

const POLL_MS = 2500;
const MATCH_CANDIDATES = 20;

export type RequestedSongStage =
  | { kind: 'downloading' }
  | { kind: 'waiting' }
  | { kind: 'analyzing'; percent: number }
  | { kind: 'queued' }
  | { kind: 'failed'; message: string | null };

export type RequestedSong = {
  key: string;
  title: string;
  artist: string;
  stage: RequestedSongStage;
};

type Outcome = { kind: 'queued' } | { kind: 'failed'; message: string | null };

const normalize = (value: string): string => value.trim().toLowerCase().replaceAll(/\s+/g, ' ');

/** A download lands in the library under its own tags, so match on those. */
async function findInLibrary(track: RequestTrack): Promise<Song | null> {
  const title = normalize(track.title);
  const artists = track.artists.map(normalize).filter((artist) => artist !== '');
  const { processed } = await loadSongs({
    search: track.title,
    filters: {
      artist: null,
      album: null,
      playlist: null,
      query: null,
      status: null,
      transcript_source: null,
      search: null,
      genre: null,
      folder: null,
      source_id: null,
    },
    sort: null,
    skip: 0,
    take: MATCH_CANDIDATES,
  });

  return (
    processed.find((song) => {
      if (normalize(song.title) !== title) {
        return false;
      }
      const songArtist = normalize(song.artist);

      return (
        artists.length === 0 ||
        artists.some((artist) => songArtist.includes(artist) || artist.includes(songArtist))
      );
    }) ?? null
  );
}

/** Not in the library yet: the download decides what the guest sees. */
function downloadStage(job: SongRequestJob | undefined): RequestedSongStage {
  if (job?.status.state === 'failed') {
    return { kind: 'failed', message: job.status.message };
  }

  return job !== undefined && isSongRequestActive(job.status)
    ? { kind: 'downloading' }
    : { kind: 'waiting' };
}

/** In the library but not singable until its analysis finishes. */
function analysisStage(status: QueuedStatus | undefined): RequestedSongStage {
  if (typeof status === 'object' && 'Analyzing' in status) {
    return { kind: 'analyzing', percent: Math.round(status.Analyzing) };
  }
  if (typeof status === 'object' && 'Failed' in status) {
    return { kind: 'failed', message: status.Failed };
  }

  return { kind: 'waiting' };
}

/**
 * Follows the songs this guest requested for download and queues each one as
 * soon as it is analyzed. This runs on the phone, so a request is only queued
 * while the party page stays open.
 */
export function useRequestedSongs(token: string) {
  const queryClient = useQueryClient();
  const [tracks, setTracks] = useState<readonly RequestTrack[]>([]);
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome>>(new Map());
  const attemptedRef = useRef(new Set<string>());
  const open = tracks.filter((track) => !outcomes.has(track.id));
  const watching = open.length > 0;

  const { data: jobs = [] } = useSongRequestQueue(watching);
  const { data: analysis } = useQuery({
    queryKey: ANALYSIS_QUEUE,
    queryFn: loadAnalysisQueue,
    enabled: watching,
    refetchInterval: POLL_MS,
  });
  const { data: matches } = useQuery({
    queryKey: [...SONGS, 'party-requested', open.map((track) => track.id)],
    queryFn: async () => {
      const found = await Promise.all(
        open.map(async (track) => [track.id, await findInLibrary(track)] as const),
      );
      return new Map(found);
    },
    enabled: watching,
    refetchInterval: POLL_MS,
  });

  useEffect(() => {
    if (matches === undefined) {
      return;
    }

    for (const [key, song] of matches) {
      if (song?.is_analyzed !== true || attemptedRef.current.has(key)) {
        continue;
      }
      attemptedRef.current.add(key);

      const settle = (outcome: Outcome) =>
        setOutcomes((current) => new Map(current).set(key, outcome));
      addPartyQueueEntry(token, song.file_hash)
        .then((entries) => {
          queryClient.setQueryData(PLAYBACK_QUEUE, entries);
          settle({ kind: 'queued' });
          return undefined;
        })
        .catch((error: unknown) => {
          settle(
            partyErrorCode(error) === 'party-already-queued'
              ? { kind: 'queued' }
              : { kind: 'failed', message: error instanceof Error ? error.message : null },
          );
        });
    }
  }, [matches, queryClient, token]);

  const follow = useCallback((requested: readonly RequestTrack[]) => {
    setTracks((current) => {
      const known = new Set(current.map((track) => track.id));
      const added = requested.filter((track) => !known.has(track.id));

      return added.length > 0 ? [...current, ...added] : current;
    });
  }, []);

  const stageOf = (track: RequestTrack): RequestedSongStage => {
    const song = matches?.get(track.id) ?? null;

    return (
      outcomes.get(track.id) ??
      (song === null
        ? downloadStage(jobs.find((job) => job.track.id === track.id))
        : analysisStage(analysis?.entries[song.file_hash]))
    );
  };

  const requested: RequestedSong[] = tracks.map((track) => ({
    key: track.id,
    title: track.title,
    artist: track.artists.join(', '),
    stage: stageOf(track),
  }));

  return { requested, follow };
}
