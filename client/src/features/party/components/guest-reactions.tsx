import { PARTY_REACTIONS, type PartyReaction, type PartySnapshot } from '@/bridge/party';
import type { PlaybackProgress } from '@/bridge/playback-remote';
import { REACTION_EMOJI, REACTION_LABELS } from '@/features/party/lib/reactions';
import { t, useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';

type GuestReactionsProps = {
  party: PartySnapshot | undefined;
  progress: PlaybackProgress | undefined;
  onReact: (reaction: PartyReaction) => void;
};

/** Cheers for whoever is singing; they show up on the host's screen. */
export function GuestReactions({ party, progress, onReact }: GuestReactionsProps) {
  useTranslation();

  if (party?.reactions !== true || party.stage === null || progress?.active !== true) {
    return null;
  }

  return (
    <fieldset className="flex gap-2">
      <legend className="sr-only">{t('party.reactions.group')}</legend>
      {PARTY_REACTIONS.map((reaction) => (
        <Button
          key={reaction}
          variant="outline"
          className="h-12 flex-1 text-xl"
          aria-label={t(REACTION_LABELS[reaction])}
          onClick={() => onReact(reaction)}
        >
          <span aria-hidden="true">{REACTION_EMOJI[reaction]}</span>
        </Button>
      ))}
    </fieldset>
  );
}
