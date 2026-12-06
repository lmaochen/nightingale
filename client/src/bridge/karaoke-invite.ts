import { z } from 'zod';

import { isTauri } from './runtime';

const karaokeInviteSchema = z.object({
  url: z.string().nullable(),
  qrSvg: z.string().nullable(),
  pin: z.string(),
});

export type KaraokeInvite = z.infer<typeof karaokeInviteSchema>;

/**
 * Guest invite link (and its QR code) for the karaoke lobby. Only the
 * self-hosted server issues these; the desktop app has no web lobby.
 */
export const loadKaraokeInvite = async (): Promise<KaraokeInvite | null> => {
  if (isTauri) {
    return null;
  }

  const response = await fetch('/api/karaoke/invite');
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  return karaokeInviteSchema.parse(await response.json());
};
