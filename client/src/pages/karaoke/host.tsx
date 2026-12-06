import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';

import { loadKaraokeInvite } from '@/bridge/karaoke-invite';
import { useJukeboxSession } from '@/features/playback/hooks/use-jukebox-session';
import { t, useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import { useConfig } from '@/shared/config/use-config';

const DEFAULT_HOST_NAME = 'Host';
const KARAOKE_INVITE = ['karaoke-invite'];

const qrDataUrl = (svg: string): string => `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;

function GuestInvite({ pin }: { pin: string }) {
  useTranslation();
  const { data } = useQuery({
    queryKey: [...KARAOKE_INVITE, pin],
    queryFn: loadKaraokeInvite,
    retry: false,
  });

  if (typeof data?.qrSvg !== 'string' || data.qrSvg === '') {
    return null;
  }

  return (
    <div className="mt-6 flex flex-col items-center gap-2">
      <div className="size-48 rounded-xl bg-white p-3 shadow-sm ring-1 ring-black/10 sm:size-56">
        <img
          src={qrDataUrl(data.qrSvg)}
          alt={t('karaoke.host.inviteQrAlt')}
          className="size-full"
        />
      </div>
      <p className="text-base font-medium">{t('karaoke.host.scanToJoin')}</p>
      <p className="max-w-sm text-sm text-white/60">{t('karaoke.host.scanToJoinDescription')}</p>
    </div>
  );
}

export function KaraokeHostPage() {
  const { data: config } = useConfig();
  const { connected, snapshot, actions, me } = useJukeboxSession();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [name, setName] = useState(DEFAULT_HOST_NAME);
  const [pin, setPin] = useState('1234');
  const autoNextHandledRef = useRef(false);
  const lastJoinAttemptRef = useRef<string | null>(null);

  useEffect(() => {
    setName(config?.karaoke_display_name ?? DEFAULT_HOST_NAME);
    setPin(config?.karaoke_pin ?? '1234');
  }, [config?.karaoke_display_name, config?.karaoke_pin]);

  useEffect(() => {
    if (!connected) {
      return;
    }
    if (me?.role === 'host') {
      return;
    }
    const joinName = name.trim() || DEFAULT_HOST_NAME;
    const attemptKey = `${pin}::${joinName}`;
    if (lastJoinAttemptRef.current === attemptKey) {
      return;
    }
    lastJoinAttemptRef.current = attemptKey;
    actions.join(pin, joinName, true);
  }, [actions, connected, me?.role, name, pin]);

  useEffect(() => {
    const shouldAutoNext = searchParams.get('autoNext') === '1';
    if (!shouldAutoNext || autoNextHandledRef.current || me?.role !== 'host') {
      return;
    }

    autoNextHandledRef.current = true;
    actions.adminAction('next-song');
    const next = new URLSearchParams(searchParams);
    next.delete('autoNext');
    setSearchParams(next, { replace: true });
  }, [actions, me?.role, searchParams, setSearchParams]);

  const hostOccupied = snapshot?.host != null && me?.role !== 'host';
  const handleExitHost = () => {
    actions.leave();
    navigate('/', { replace: true });
  };

  return (
    <div className="fixed inset-0 overflow-y-auto overscroll-y-contain bg-black text-white touch-pan-y">
      <div className="absolute inset-0 bg-gradient-to-b from-zinc-900/50 to-black" />
      <div className="relative z-10 flex min-h-full flex-col items-center justify-center px-4 py-6 text-center sm:px-6">
        <div className="absolute right-3 top-3 sm:right-4 sm:top-4">
          <Button variant="outline" size="sm" onClick={handleExitHost}>
            Exit Host
          </Button>
        </div>
        <p className="text-xs uppercase tracking-[0.2em] text-white/60">Nightingale Booth</p>
        <h1 className="mt-3 text-4xl font-semibold md:text-6xl">
          {snapshot?.current_song ? 'Now Playing' : 'Waiting for songs'}
        </h1>
        <p className="mt-3 text-lg text-white/80">
          {snapshot?.current_song
            ? 'Playback is running on this host display'
            : 'Guests can queue songs from their phones'}
        </p>
        <p className="mt-2 text-base text-white/70">Join code: {snapshot?.session_pin ?? pin}</p>
        <GuestInvite pin={snapshot?.session_pin ?? pin} />
        {hostOccupied && (
          <p className="mt-3 text-sm text-amber-300">
            Host is already claimed by another device. Close that session, then reload this page.
          </p>
        )}
        <div className="mt-6 w-full max-w-2xl rounded-md border border-white/20 bg-black/40 p-4 text-left sm:mt-8">
          <p className="text-xs uppercase tracking-[0.18em] text-white/60">Up Next</p>
          <div className="mt-2 max-h-[42vh] space-y-1 overflow-y-auto pr-1">
            {(snapshot?.queue ?? []).slice(0, 6).map((item, idx) => (
              <p key={item.id} className="truncate text-sm text-white/80">
                {idx + 1}. {item.title} - {item.requested_by_display_name}
              </p>
            ))}
            {(snapshot?.queue ?? []).length === 0 && (
              <p className="text-sm text-white/50">Queue is empty</p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
