import { useEffect } from 'react';

import { clearPartyStageOnUnload, savePartyStage } from '@/bridge/party';

type StageInput = {
  fileHash: string;
  title: string;
  artist: string;
  singer: string | undefined;
};

/**
 * Tells guests what is on stage for as long as the playback surface shows it,
 * including a playback window that closes without unmounting.
 */
export function usePartyStage({ fileHash, title, artist, singer }: StageInput): void {
  useEffect(() => {
    savePartyStage({ fileHash, title, artist, singer: singer ?? null }).catch(() => undefined);

    window.addEventListener('pagehide', clearPartyStageOnUnload);
    return () => {
      window.removeEventListener('pagehide', clearPartyStageOnUnload);
      savePartyStage(null).catch(() => undefined);
    };
  }, [artist, fileHash, singer, title]);
}
