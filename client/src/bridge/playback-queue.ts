import { z } from 'zod';

import { invoke, listen, type UnlistenFn } from './runtime';
import { partyGuestSchema, songSchema } from './schemas';

const playbackQueueEntrySchema = z.object({
  id: z.string(),
  song: songSchema,
  tempo: z.number(),
  keyOffset: z.number(),
  requestedBy: partyGuestSchema.nullable(),
});
const playbackQueueSchema = z.array(playbackQueueEntrySchema);

export type PlaybackQueueEntry = z.infer<typeof playbackQueueEntrySchema>;

export const parsePlaybackQueue = (value: unknown): PlaybackQueueEntry[] =>
  playbackQueueSchema.parse(value);

export const loadPlaybackQueue = async (): Promise<PlaybackQueueEntry[]> =>
  parsePlaybackQueue(await invoke('load_playback_queue'));

type AddPlaybackQueueEntryArgs = {
  fileHash: string;
  sourceId: string | null;
  tempo: number;
  keyOffset: number;
  addToFront?: boolean;
};

export const addPlaybackQueueEntry = async ({
  fileHash,
  sourceId,
  tempo,
  keyOffset,
  addToFront = false,
}: AddPlaybackQueueEntryArgs): Promise<PlaybackQueueEntry[]> =>
  parsePlaybackQueue(
    await invoke('add_playback_queue_entry', {
      fileHash,
      sourceId,
      tempo,
      keyOffset,
      addToFront,
    }),
  );

export const movePlaybackQueueEntry = async (
  id: string,
  targetIndex: number,
): Promise<PlaybackQueueEntry[]> =>
  parsePlaybackQueue(await invoke('move_playback_queue_entry', { id, targetIndex }));

export const removePlaybackQueueEntry = async (id: string): Promise<PlaybackQueueEntry[]> =>
  parsePlaybackQueue(await invoke('remove_playback_queue_entry', { id }));

export const clearPlaybackQueue = async (): Promise<PlaybackQueueEntry[]> =>
  parsePlaybackQueue(await invoke('clear_playback_queue'));

export const onPlaybackQueueChanged = async (
  callback: (entries: PlaybackQueueEntry[]) => void,
): Promise<UnlistenFn> =>
  await listen<unknown>('playback-queue-changed', ({ payload }) =>
    callback(parsePlaybackQueue(payload)),
  );
