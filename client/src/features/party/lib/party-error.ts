import { partyErrorCode, type PartyErrorCode } from '@/bridge/party';
import { t, type TranslationKey } from '@/i18n';

const MESSAGES = {
  'party-disabled': 'party.errors.disabled',
  'party-invalid-pin': 'party.errors.invalidPin',
  'party-name-required': 'party.errors.nameRequired',
  'party-not-joined': 'party.errors.notJoined',
  'party-controls-disabled': 'party.errors.controlsDisabled',
  'party-not-requester': 'party.errors.notRequester',
  'party-already-queued': 'party.errors.alreadyQueued',
  'party-reactions-disabled': 'party.reactions.disabled',
  'party-reactions-too-fast': 'party.reactions.tooFast',
} satisfies Record<PartyErrorCode, TranslationKey>;

/** Copy for a refused party request; anything else is reported as the host sent it. */
export const partyErrorMessage = (error: unknown): string => {
  const code = partyErrorCode(error);
  if (code !== null) {
    return t(MESSAGES[code]);
  }

  return t('party.errors.requestFailed', {
    value1: error instanceof Error ? error.message : String(error),
  });
};
