import { z } from 'zod';

import type { PartyTicket } from '@/bridge/party';
import { partyGuestSchema } from '@/bridge/schemas';

const STORAGE_KEY = 'nightingale.party.ticket';

const storedTicketSchema = z.object({
  token: z.string().min(1),
  guest: partyGuestSchema,
});

/** The join ticket survives reloads, so a phone that slept stays in the party. */
export const loadGuestTicket = (): PartyTicket | null => {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) {
      return null;
    }

    const parsed = storedTicketSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    // Unreadable or blocked storage only means the guest joins again.
    return null;
  }
};

export const storeGuestTicket = (ticket: PartyTicket | null): void => {
  try {
    if (ticket === null) {
      window.localStorage.removeItem(STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(ticket));
  } catch {
    // Without storage the ticket still works until the page reloads.
  }
};
