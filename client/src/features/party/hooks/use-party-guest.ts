import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { toast } from 'sonner';

import {
  addPartyQueueEntry,
  joinParty,
  leaveParty,
  movePartyQueueEntry,
  partyErrorCode,
  removePartyQueueEntry,
  requestPartyCommand,
  requestPartyControl,
  resumeParty,
  sendPartyReaction,
  type PartyCommand,
  type PartyControl,
  type PartyReaction,
  type PartyTicket,
} from '@/bridge/party';
import type { PlaybackQueueEntry } from '@/bridge/playback-queue';
import type { PartyGuest } from '@/bridge/schemas';
import { loadGuestTicket, storeGuestTicket } from '@/features/party/lib/guest-ticket';
import { partyErrorMessage } from '@/features/party/lib/party-error';
import { PARTY, PLAYBACK_QUEUE } from '@/shared/query-keys';

const GUEST_KEY = [...PARTY, 'guest'];
const MAX_RESUME_RETRIES = 3;

/** A refused rejoin (wrong PIN by now, party off) just means joining by hand. */
async function rejoin(pin: string, name: string): Promise<PartyTicket | null> {
  try {
    return await joinParty(pin, name);
  } catch (error) {
    if (partyErrorCode(error) === null) {
      throw error;
    }
    return null;
  }
}

export type PartyGuestSession =
  | { status: 'checking' }
  | { status: 'signed-out' }
  | { status: 'joined'; token: string; guest: PartyGuest };

/**
 * The phone's membership in the party. A stored ticket is confirmed with the
 * host on load and after every reconnect; if the host no longer knows it (it
 * restarted) and the invite link carried the PIN, the guest is rejoined under
 * the same name without being asked again.
 */
export function usePartyGuest(invitePin: string) {
  const queryClient = useQueryClient();
  const [ticket, setTicket] = useState<PartyTicket | null>(loadGuestTicket);

  const adopt = useCallback((next: PartyTicket | null) => {
    storeGuestTicket(next);
    setTicket(next);
  }, []);

  const token = ticket?.token ?? null;
  const storedName = ticket?.guest.name ?? '';
  const confirmed = useQuery({
    queryKey: [...GUEST_KEY, token],
    enabled: token !== null,
    queryFn: async (): Promise<PartyGuest | null> => {
      if (token === null) {
        return null;
      }
      try {
        return await resumeParty(token);
      } catch (error) {
        const code = partyErrorCode(error);
        if (code === null) {
          throw error;
        }

        const fresh =
          code === 'party-not-joined' && invitePin !== ''
            ? await rejoin(invitePin, storedName)
            : null;
        adopt(fresh);
        return fresh?.guest ?? null;
      }
    },
    retry: (failures) => failures < MAX_RESUME_RETRIES,
  });

  const join = useMutation({
    mutationFn: ({ pin, name }: { pin: string; name: string }) => joinParty(pin, name),
    onSuccess: (fresh) => {
      queryClient.setQueryData([...GUEST_KEY, fresh.token], fresh.guest);
      adopt(fresh);
    },
  });

  const leave = useCallback(() => {
    if (token !== null) {
      // The host forgets the ticket either way once this phone drops it.
      leaveParty(token).catch(() => undefined);
    }
    adopt(null);
  }, [adopt, token]);

  let session: PartyGuestSession = { status: 'signed-out' };
  if (ticket !== null) {
    const guest = confirmed.data ?? (confirmed.isError ? ticket.guest : undefined);
    session =
      guest === undefined
        ? { status: 'checking' }
        : { status: 'joined', token: ticket.token, guest };
  }

  return {
    session,
    join: join.mutate,
    joining: join.isLoading,
    joinError: join.error,
    leave,
  };
}

/**
 * Everything a joined guest can ask of the host. Refusals are reported in the
 * guest's language; a ticket the host no longer knows is re-checked so the
 * phone rejoins instead of failing every tap.
 */
export function usePartyGuestActions(token: string) {
  const queryClient = useQueryClient();

  const onError = (error: unknown) => {
    if (partyErrorCode(error) === 'party-not-joined') {
      void queryClient.invalidateQueries({ queryKey: GUEST_KEY });
    }
    toast.error(partyErrorMessage(error));
  };
  const onQueue = (entries: PlaybackQueueEntry[]) =>
    queryClient.setQueryData(PLAYBACK_QUEUE, entries);

  const add = useMutation({
    mutationFn: (fileHash: string) => addPartyQueueEntry(token, fileHash),
    onSuccess: onQueue,
    onError,
  });
  const remove = useMutation({
    mutationFn: (id: string) => removePartyQueueEntry(token, id),
    onSuccess: onQueue,
    onError,
  });
  const move = useMutation({
    mutationFn: ({ id, targetIndex }: { id: string; targetIndex: number }) =>
      movePartyQueueEntry(token, id, targetIndex),
    onSuccess: onQueue,
    onError,
  });
  const command = useMutation({
    mutationFn: (next: PartyCommand) => requestPartyCommand(token, next),
    onError,
  });
  const control = useMutation({
    mutationFn: (next: PartyControl) => requestPartyControl(token, next),
    onError,
  });
  const react = useMutation({
    mutationFn: (reaction: PartyReaction) => sendPartyReaction(token, reaction),
    onError: (error: unknown) => {
      // Tapping faster than the host accepts just drops the extra reactions.
      if (partyErrorCode(error) !== 'party-reactions-too-fast') {
        onError(error);
      }
    },
  });

  return { add, remove, move, command, control, react };
}
