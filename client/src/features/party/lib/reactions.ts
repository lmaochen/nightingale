import type { PartyReaction } from '@/bridge/party';
import type { TranslationKey } from '@/i18n';

export const REACTION_EMOJI = {
  clap: '👏',
  fire: '🔥',
  heart: '❤️',
  laugh: '😂',
  party: '🎉',
} satisfies Record<PartyReaction, string>;

export const REACTION_LABELS = {
  clap: 'party.reactions.clap',
  fire: 'party.reactions.fire',
  heart: 'party.reactions.heart',
  laugh: 'party.reactions.laugh',
  party: 'party.reactions.party',
} satisfies Record<PartyReaction, TranslationKey>;
