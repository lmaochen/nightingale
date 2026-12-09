import { useQuery } from '@tanstack/react-query';
import { MicVocalIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';

import { loadKaraokeInvite } from '@/bridge/karaoke-invite';
import type { PartySnapshot } from '@/bridge/party';
import type { PlaybackQueueEntry } from '@/bridge/playback-queue';
import { AlbumArt } from '@/features/library/components/song/album-art';
import { useBoothAutoplay, type BoothStage } from '@/features/party/hooks/use-booth-autoplay';
import { useNextSongPrewarm } from '@/features/party/hooks/use-next-song-prewarm';
import { usePartyQuery } from '@/features/party/queries/use-party';
import { t, tp, useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import { Spinner } from '@/shared/components/ui/spinner';
import { useConfig } from '@/shared/config/use-config';
import { useLatestRef } from '@/shared/hooks/use-latest-ref';
import { PARTY } from '@/shared/query-keys';

const COUNTDOWN_SECONDS = 10;
const UP_NEXT_LIMIT = 6;

const qrDataUrl = (svg: string): string => `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;

/** Only a self-hosted server has a guest lobby to invite people to. */
function Invite() {
  const { data } = useQuery({
    queryKey: [...PARTY, 'invite'],
    queryFn: loadKaraokeInvite,
    retry: false,
  });
  const qrSvg = data?.qrSvg ?? '';

  if (data === undefined || data === null) {
    return null;
  }

  return (
    <div className="flex flex-col items-center gap-3 text-center">
      {qrSvg === '' ? null : (
        <>
          <div className="size-48 rounded-xl bg-white p-3 shadow-sm ring-1 ring-black/10 lg:size-64">
            <img src={qrDataUrl(qrSvg)} alt={t('karaoke.host.inviteQrAlt')} className="size-full" />
          </div>
          <p className="text-lg font-medium">{t('karaoke.host.scanToJoin')}</p>
        </>
      )}
      <p className="text-sm text-muted-foreground">
        {t('party.booth.joinCode', { value1: data.pin })}
      </p>
    </div>
  );
}

/** Mounted per queue entry, so a new song at the head restarts the count. */
function Countdown({ seconds, onElapsed }: { seconds: number; onElapsed: () => void }) {
  const [secondsLeft, setSecondsLeft] = useState(seconds);
  const onElapsedRef = useLatestRef(onElapsed);
  const firedRef = useRef(false);

  useEffect(() => {
    const timer = setInterval(() => setSecondsLeft((left) => Math.max(0, left - 1)), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (secondsLeft > 0 || firedRef.current) {
      return;
    }

    firedRef.current = true;
    onElapsedRef.current();
  }, [onElapsedRef, secondsLeft]);

  if (seconds === 0) {
    return null;
  }

  return (
    <p className="text-lg text-muted-foreground tabular-nums" aria-live="polite">
      {tp('party.booth.startsIn', secondsLeft)}
    </p>
  );
}

function Singer({ entry }: { entry: PlaybackQueueEntry }) {
  if (entry.requestedBy === null) {
    return null;
  }

  return (
    <p className="flex min-w-0 items-center gap-2 text-2xl font-medium text-primary">
      <MicVocalIcon className="size-6 shrink-0" aria-hidden="true" />
      <span className="truncate">{entry.requestedBy.name}</span>
    </p>
  );
}

type NextCardProps = {
  stage: Exclude<BoothStage, { kind: 'playing' | 'empty' }>;
  countdownSeconds: number;
  onStart: () => void;
  onHold: () => void;
  onResume: () => void;
};

function NextStatus({
  stage,
  countdownSeconds,
  onStart,
}: Pick<NextCardProps, 'stage' | 'countdownSeconds' | 'onStart'>) {
  if (stage.kind === 'starting') {
    return (
      <output className="flex items-center gap-2 text-lg text-muted-foreground">
        <Spinner />
        {t('playbackQueue.queueSidebar.preparingPlayback')}
      </output>
    );
  }
  if (stage.kind === 'next') {
    return (
      <Countdown
        key={`${stage.entry.id}:${countdownSeconds}`}
        seconds={countdownSeconds}
        onElapsed={onStart}
      />
    );
  }

  return <p className="text-lg text-muted-foreground">{t('party.booth.held')}</p>;
}

function NextCard({ stage, countdownSeconds, onStart, onHold, onResume }: NextCardProps) {
  const { entry } = stage;

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm tracking-widest text-muted-foreground uppercase">
        {t('party.booth.nextUp')}
      </p>
      <div className="flex min-w-0 items-center gap-5">
        <AlbumArt song={entry.song} className="size-28 rounded-lg lg:size-40" lazy={false} />
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="truncate text-3xl font-semibold lg:text-5xl">{entry.song.title}</h1>
          <p className="truncate text-xl text-muted-foreground">{entry.song.artist}</p>
          <Singer entry={entry} />
        </div>
      </div>

      <NextStatus stage={stage} countdownSeconds={countdownSeconds} onStart={onStart} />

      {stage.kind === 'starting' ? null : (
        <div className="flex flex-wrap gap-2">
          <Button size="lg" onClick={onStart}>
            {t('party.booth.startNow')}
          </Button>
          {stage.kind === 'next' ? (
            <Button size="lg" variant="outline" onClick={onHold}>
              {t('party.booth.hold')}
            </Button>
          ) : (
            <Button size="lg" variant="outline" onClick={onResume}>
              {t('party.booth.resume')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

type StageCardProps = Omit<NextCardProps, 'stage'> & {
  stage: BoothStage;
  party: PartySnapshot | undefined;
};

function StageCard({ stage, party, ...actions }: StageCardProps) {
  if (stage.kind === 'empty') {
    return (
      <div className="flex flex-col gap-2">
        <h1 className="text-4xl font-semibold lg:text-6xl">{t('party.booth.waiting')}</h1>
        <p className="text-lg text-muted-foreground">{t('party.booth.waitingDescription')}</p>
      </div>
    );
  }
  if (stage.kind === 'playing') {
    return (
      <div className="flex flex-col gap-2">
        <p className="text-sm tracking-widest text-muted-foreground uppercase">
          {t('party.stage.nowPlaying')}
        </p>
        <h1 className="text-4xl font-semibold lg:text-6xl">{party?.stage?.title ?? ''}</h1>
        <p className="text-xl text-muted-foreground">{party?.stage?.artist ?? ''}</p>
      </div>
    );
  }

  return <NextCard stage={stage} {...actions} />;
}

function UpNext({ entries }: { entries: readonly PlaybackQueueEntry[] }) {
  if (entries.length === 0) {
    return null;
  }

  const hidden = entries.length - UP_NEXT_LIMIT;

  return (
    <section className="flex flex-col gap-2" aria-label={t('party.booth.afterThat')}>
      <h2 className="text-sm tracking-widest text-muted-foreground uppercase">
        {t('party.booth.afterThat')}
      </h2>
      <ol className="divide-y rounded-lg border">
        {entries.slice(0, UP_NEXT_LIMIT).map((entry) => (
          <li key={entry.id} className="flex items-center gap-3 px-3 py-2">
            <AlbumArt song={entry.song} className="size-10 rounded-sm" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{entry.song.title}</p>
              <p className="truncate text-xs text-muted-foreground">{entry.song.artist}</p>
            </div>
            {entry.requestedBy === null ? null : (
              <span className="max-w-[40%] shrink-0 truncate text-sm text-primary">
                {entry.requestedBy.name}
              </span>
            )}
          </li>
        ))}
      </ol>
      {hidden > 0 ? (
        <p className="text-sm text-muted-foreground">{tp('party.booth.more', hidden)}</p>
      ) : null}
    </section>
  );
}

/**
 * The shared screen between songs: who is up, a countdown to hand over the
 * microphone, and the invite for new guests. Songs start from here and return
 * here when they end.
 */
export function PartyBoothPage() {
  useTranslation();
  const navigate = useNavigate();
  const { data: party } = usePartyQuery();
  const { data: config } = useConfig();
  const { stage, entries, start, hold, resume } = useBoothAutoplay();
  const countdownSeconds = config?.karaoke_countdown === false ? 0 : COUNTDOWN_SECONDS;
  const waiting = stage.kind === 'empty' || stage.kind === 'playing' ? entries : entries.slice(1);

  useNextSongPrewarm(entries.at(0)?.song.file_hash);

  return (
    <div className="fixed inset-0 overflow-y-auto overscroll-y-contain bg-background text-foreground">
      <div className="mx-auto flex min-h-full max-w-6xl flex-col gap-8 px-6 py-6">
        <header className="flex items-center justify-between gap-4">
          <p className="text-sm tracking-widest text-muted-foreground uppercase">
            {t('party.booth.title')}
            {party === undefined ? null : ` · ${tp('party.booth.guests', party.guests.length)}`}
          </p>
          <Button variant="outline" size="sm" onClick={() => void navigate('/', { replace: true })}>
            {t('party.booth.exit')}
          </Button>
        </header>

        {party?.enabled === false ? (
          <p className="text-lg text-muted-foreground">{t('party.errors.disabled')}</p>
        ) : (
          <div className="grid flex-1 items-start gap-10 lg:grid-cols-[minmax(0,1fr)_auto]">
            <div className="flex min-w-0 flex-col gap-8">
              <StageCard
                stage={stage}
                party={party}
                countdownSeconds={countdownSeconds}
                onStart={start}
                onHold={hold}
                onResume={resume}
              />
              <UpNext entries={waiting} />
            </div>
            <Invite />
          </div>
        )}
      </div>
    </div>
  );
}
