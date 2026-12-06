import { z } from 'zod';

import { invoke } from './runtime';

const requestTrackSchema = z.object({
  id: z.string(),
  title: z.string(),
  artists: z.array(z.string()),
  album: z.string().nullable(),
  duration_ms: z.number().nullable(),
});

export type RequestTrack = z.infer<typeof requestTrackSchema>;

const lookupResultSchema = z.object({
  kind: z.enum(['search', 'track', 'album', 'playlist', 'artist']),
  id: z.string().nullable(),
  title: z.string().nullable(),
  total: z.number(),
  tracks: z.array(requestTrackSchema),
});

export type SongRequestLookup = z.infer<typeof lookupResultSchema>;

const requestStatusSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('queued') }),
  z.object({ state: z.literal('preparing') }),
  z.object({ state: z.literal('matching') }),
  z.object({ state: z.literal('downloading') }),
  z.object({ state: z.literal('done'), file_name: z.string() }),
  z.object({ state: z.literal('failed'), message: z.string() }),
]);

export type SongRequestStatus = z.infer<typeof requestStatusSchema>;

const requestJobSchema = z.object({
  id: z.string(),
  track: requestTrackSchema,
  requester: z.enum(['host', 'guest']),
  status: requestStatusSchema,
  eta_seconds: z.number().nullable(),
});

export type SongRequestJob = z.infer<typeof requestJobSchema>;

const snapshotSchema = z.object({ jobs: z.array(requestJobSchema) });

const enqueueOutcomeSchema = z.object({ added: z.number(), skipped: z.number() });

export type SongRequestEnqueueOutcome = z.infer<typeof enqueueOutcomeSchema>;

export type SongRequestAudience = 'host' | 'guest';

const commandFor = (base: string, audience: SongRequestAudience): string =>
  audience === 'guest' ? `${base}_guest` : base;

export const lookupSongRequest = async (
  query: string,
  audience: SongRequestAudience,
): Promise<SongRequestLookup> =>
  lookupResultSchema.parse(await invoke(commandFor('song_request_lookup', audience), { query }));

export const enqueueSongRequests = async (
  tracks: readonly RequestTrack[],
  audience: SongRequestAudience,
): Promise<SongRequestEnqueueOutcome> =>
  enqueueOutcomeSchema.parse(
    await invoke(commandFor('song_request_enqueue', audience), { tracks }),
  );

export const loadSongRequestQueue = async (): Promise<SongRequestJob[]> =>
  snapshotSchema.parse(await invoke('song_request_queue')).jobs;

export const clearFinishedSongRequests = async (): Promise<void> => {
  await invoke('song_request_clear_finished');
};

/** Permanently deletes a song Nightingale downloaded into the Requests folder. */
export const deleteRequestedSong = async (fileHash: string): Promise<void> => {
  await invoke('song_request_delete_song', { fileHash });
};

const watchedPlaylistSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  last_checked: z.number().nullable(),
  last_added: z.number(),
  last_error: z.string().nullable(),
  checking: z.boolean(),
});

export type WatchedPlaylist = z.infer<typeof watchedPlaylistSchema>;

export const loadWatchedPlaylists = async (): Promise<WatchedPlaylist[]> =>
  z.array(watchedPlaylistSchema).parse(await invoke('song_request_watches'));

export const watchPlaylist = async (link: string): Promise<WatchedPlaylist> =>
  watchedPlaylistSchema.parse(await invoke('song_request_watch', { link }));

export const unwatchPlaylist = async (id: string): Promise<void> => {
  await invoke('song_request_unwatch', { id });
};

export const checkWatchedPlaylist = async (id: string): Promise<void> => {
  await invoke('song_request_watch_check', { id });
};

export const isSongRequestActive = (status: SongRequestStatus): boolean =>
  status.state !== 'done' && status.state !== 'failed';
