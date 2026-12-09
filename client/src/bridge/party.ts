import { z } from 'zod';

import { parsePlaybackQueue, type PlaybackQueueEntry } from './playback-queue';
import type { PlaybackControl } from './playback-remote';
import { invoke, invokeOnUnload, listen, type UnlistenFn } from './runtime';
import { partyGuestSchema, type PartyGuest } from './schemas';

const partyStageSchema = z.object({
  fileHash: z.string(),
  title: z.string(),
  artist: z.string(),
  singer: z.string().nullable(),
});

const partySnapshotSchema = z.object({
  enabled: z.boolean(),
  allowGuestControls: z.boolean(),
  reactions: z.boolean(),
  guests: z.array(partyGuestSchema),
  stage: partyStageSchema.nullable(),
});

const partyTicketSchema = z.object({
  token: z.string().min(1),
  guest: partyGuestSchema,
});

export type PartyStage = z.infer<typeof partyStageSchema>;
export type PartySnapshot = z.infer<typeof partySnapshotSchema>;
export type PartyTicket = z.infer<typeof partyTicketSchema>;

/** Transport actions a guest may request; the host decides how to run them. */
export type PartyCommand = 'pause' | 'resume' | 'skip' | 'start';

/** The subset of playback controls the host accepts from guests. */
export type PartyControl = Extract<
  PlaybackControl,
  {
    type:
      | 'skip-intro'
      | 'skip-outro'
      | 'skip-gap'
      | 'set-guide-volume'
      | 'select-theme'
      | 'select-flavor'
      | 'select-lyrics-vertical'
      | 'select-lyrics-horizontal'
      | 'set-lyrics-scale';
  }
>;

/** The fixed set of reactions the host accepts from guests. */
export const PARTY_REACTIONS = ['clap', 'fire', 'heart', 'laugh', 'party'] as const;

export type PartyReaction = (typeof PARTY_REACTIONS)[number];

const partyReactionEventSchema = z.object({ reaction: z.enum(PARTY_REACTIONS) });

const PARTY_ERROR_CODES = [
  'party-disabled',
  'party-invalid-pin',
  'party-name-required',
  'party-not-joined',
  'party-controls-disabled',
  'party-not-requester',
  'party-already-queued',
  'party-reactions-disabled',
  'party-reactions-too-fast',
] as const;

export type PartyErrorCode = (typeof PARTY_ERROR_CODES)[number];

/** The host answers refused party requests with a stable code as the message. */
export const partyErrorCode = (error: unknown): PartyErrorCode | null => {
  if (!(error instanceof Error)) {
    return null;
  }

  return PARTY_ERROR_CODES.find((code) => code === error.message.trim()) ?? null;
};

export const loadParty = async (): Promise<PartySnapshot> =>
  partySnapshotSchema.parse(await invoke('load_party'));

export const onPartyChanged = async (
  callback: (snapshot: PartySnapshot) => void,
): Promise<UnlistenFn> =>
  await listen<unknown>('party-changed', ({ payload }) =>
    callback(partySnapshotSchema.parse(payload)),
  );

let stagePublishes: Promise<void> = Promise.resolve();

/**
 * Published by whichever surface owns the audio engine. Publishes are sent one
 * after another: a song that ends and the next one starting must not reach the
 * host out of order and leave the stage empty.
 */
export const savePartyStage = (stage: PartyStage | null): Promise<void> => {
  const publish = async (): Promise<void> => {
    await invoke('set_party_stage', { stage });
  };
  const sent = stagePublishes.then(publish, publish);
  stagePublishes = sent.catch(() => undefined);

  return sent;
};

/** Clears the stage from a surface that is closing; still lands as its tab dies. */
export const clearPartyStageOnUnload = (): void => {
  invokeOnUnload('set_party_stage', { stage: null });
};

export const joinParty = async (pin: string, name: string): Promise<PartyTicket> =>
  partyTicketSchema.parse(await invoke('party_join', { pin, name }));

export const resumeParty = async (token: string, name?: string): Promise<PartyGuest> =>
  partyGuestSchema.parse(await invoke('party_resume', { token, name: name ?? null }));

export const leaveParty = async (token: string): Promise<void> => {
  await invoke('party_leave', { token });
};

export const addPartyQueueEntry = async (
  token: string,
  fileHash: string,
): Promise<PlaybackQueueEntry[]> =>
  parsePlaybackQueue(await invoke('party_queue_add', { token, fileHash }));

export const removePartyQueueEntry = async (
  token: string,
  id: string,
): Promise<PlaybackQueueEntry[]> =>
  parsePlaybackQueue(await invoke('party_queue_remove', { token, id }));

export const movePartyQueueEntry = async (
  token: string,
  id: string,
  targetIndex: number,
): Promise<PlaybackQueueEntry[]> =>
  parsePlaybackQueue(await invoke('party_queue_move', { token, id, targetIndex }));

export const requestPartyCommand = async (token: string, command: PartyCommand): Promise<void> => {
  await invoke('party_playback_command', { token, command });
};

export const requestPartyControl = async (token: string, control: PartyControl): Promise<void> => {
  await invoke('party_playback_control', { token, control });
};

export const sendPartyReaction = async (token: string, reaction: PartyReaction): Promise<void> => {
  await invoke('party_reaction', { token, reaction });
};

export const onPartyReaction = async (
  callback: (reaction: PartyReaction) => void,
): Promise<UnlistenFn> =>
  await listen<unknown>('party-reaction', ({ payload }) =>
    callback(partyReactionEventSchema.parse(payload).reaction),
  );
