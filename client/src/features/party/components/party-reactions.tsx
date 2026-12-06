import { useEffect, useState } from 'react';

import { onPartyReaction, type PartyReaction } from '@/bridge/party';
import { REACTION_EMOJI } from '@/features/party/lib/reactions';
import { usePartyQuery } from '@/features/party/queries/use-party';

const MAX_ON_SCREEN = 16;
const MIN_INSET_PERCENT = 1;
const INSET_SPREAD_PERCENT = 5;

type Side = 'left' | 'right';

type FloatingReaction = {
  id: number;
  reaction: PartyReaction;
  side: Side;
  insetPercent: number;
};

type PartyReactionsProps = {
  /** Where the lyrics sit; reactions keep to the other edge when it is `left` or `right`. */
  lyricsSide: string;
};

function sideFor(lyricsSide: string, id: number): Side {
  if (lyricsSide === 'left') {
    return 'right';
  }
  if (lyricsSide === 'right') {
    return 'left';
  }

  return id % 2 === 0 ? 'left' : 'right';
}

function FloatingReactions({ lyricsSide }: PartyReactionsProps) {
  const [floating, setFloating] = useState<readonly FloatingReaction[]>([]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let nextId = 0;

    void onPartyReaction((reaction) => {
      nextId += 1;
      const id = nextId;
      const item: FloatingReaction = {
        id,
        reaction,
        side: sideFor(lyricsSide, id),
        insetPercent: MIN_INSET_PERCENT + Math.random() * INSET_SPREAD_PERCENT,
      };

      setFloating((current) => (current.length >= MAX_ON_SCREEN ? current : [...current, item]));
    }).then((stop) => {
      if (cancelled) {
        stop();
        return undefined;
      }
      unlisten = stop;
      return undefined;
    });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [lyricsSide]);

  const remove = (id: number) => setFloating((current) => current.filter((item) => item.id !== id));

  return (
    <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden" aria-hidden="true">
      {floating.map((item) => (
        <span
          key={item.id}
          className="absolute bottom-[12%] animate-party-reaction text-5xl motion-reduce:animate-party-reaction-fade"
          style={{ [item.side]: `${item.insetPercent}%` }}
          onAnimationEnd={() => remove(item.id)}
        >
          {REACTION_EMOJI[item.reaction]}
        </span>
      ))}
    </div>
  );
}

/** Guests' reactions drifting up the edges of the playback screen. */
export function PartyReactions({ lyricsSide }: PartyReactionsProps) {
  const { data: party } = usePartyQuery();

  return party?.reactions === true ? <FloatingReactions lyricsSide={lyricsSide} /> : null;
}
