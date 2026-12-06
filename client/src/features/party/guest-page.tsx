import {
  ListMusicIcon,
  LogOutIcon,
  MusicIcon,
  SlidersHorizontalIcon,
  DownloadIcon,
} from 'lucide-react';
import { useSearchParams } from 'react-router';

import type { PartySnapshot } from '@/bridge/party';
import type { PlaybackQueueEntry } from '@/bridge/playback-queue';
import type { PartyGuest } from '@/bridge/schemas';
import { GuestJoinForm } from '@/features/party/components/guest-join-form';
import { GuestRemote } from '@/features/party/components/guest-remote';
import { GuestRequests } from '@/features/party/components/guest-requests';
import { GuestSongs } from '@/features/party/components/guest-songs';
import { NowPlaying } from '@/features/party/components/now-playing';
import { usePartyGuest, usePartyGuestActions } from '@/features/party/hooks/use-party-guest';
import { usePartyQuery } from '@/features/party/queries/use-party';
import { QueueList } from '@/features/playback-queue/components/queue-list';
import { usePlaybackQueueQuery } from '@/features/playback-queue/use-playback-queue';
import { useRemotePlayback } from '@/features/remote/hooks/use-remote-playback';
import { t, tp, useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import { Spinner } from '@/shared/components/ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/shared/components/ui/tabs';

const TAB_CONTENT_CLASS = 'flex min-h-0 flex-1 flex-col px-4 py-3';
const TAB_TRIGGER_CLASS = 'h-full flex-col gap-0.5 text-[0.7rem]';

/** How many songs are ahead of this guest's next turn, or `null` without one. */
function songsBeforeTurn(entries: readonly PlaybackQueueEntry[], guestId: string): number | null {
  const index = entries.findIndex((entry) => entry.requestedBy?.id === guestId);

  return index === -1 ? null : index;
}

function TurnNotice({ ahead }: { ahead: number | null }) {
  if (ahead === null) {
    return null;
  }

  return (
    <p className="text-sm font-medium text-primary" aria-live="polite">
      {ahead === 0 ? t('party.turn.next') : tp('party.turn.ahead', ahead)}
    </p>
  );
}

type GuestLobbyProps = {
  token: string;
  guest: PartyGuest;
  party: PartySnapshot | undefined;
  onLeave: () => void;
};

function GuestLobby({ token, guest, party, onLeave }: GuestLobbyProps) {
  const { data: entries = [] } = usePlaybackQueueQuery();
  const { progress, options } = useRemotePlayback();
  const { add, remove, move, command, control } = usePartyGuestActions(token);
  const canControl = party?.allowGuestControls === true;
  const queuedHashes = new Set(entries.map((entry) => entry.song.file_hash));

  return (
    <div className="mx-auto flex h-dvh max-w-xl flex-col overflow-x-hidden">
      <header className="flex flex-col gap-2 border-b px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <p className="min-w-0 truncate text-sm text-muted-foreground">
            {t('party.guest.signedInAs', { value1: guest.name })}
          </p>
          <Button variant="ghost" size="sm" onClick={onLeave}>
            <LogOutIcon aria-hidden="true" />
            {t('party.guest.leave')}
          </Button>
        </div>
        <NowPlaying stage={party?.stage ?? null} progress={progress} />
        <TurnNotice ahead={songsBeforeTurn(entries, guest.id)} />
      </header>

      <Tabs defaultValue="songs" className="flex min-h-0 flex-1 flex-col gap-0">
        <TabsContent value="songs" className={TAB_CONTENT_CLASS}>
          <GuestSongs
            queuedHashes={queuedHashes}
            addingHash={add.isLoading ? (add.variables ?? null) : null}
            onAdd={(fileHash) => add.mutate(fileHash)}
          />
        </TabsContent>
        <TabsContent value="queue" className={`${TAB_CONTENT_CLASS} overflow-y-auto`}>
          <QueueList
            entries={entries}
            disabled={move.isLoading || remove.isLoading}
            onMove={(input) => move.mutate(input)}
            onRemove={(id) => remove.mutate(id)}
            dragFromRow
            sortable={canControl}
            canRemove={(entry) => canControl || entry.requestedBy?.id === guest.id}
            viewerGuestId={guest.id}
          />
        </TabsContent>
        <TabsContent value="requests" className={TAB_CONTENT_CLASS}>
          <GuestRequests token={token} />
        </TabsContent>
        <TabsContent value="remote" className={`${TAB_CONTENT_CLASS} overflow-y-auto`}>
          <GuestRemote
            allowed={canControl}
            progress={progress}
            options={options}
            busy={command.isLoading}
            onCommand={(next) => command.mutate(next)}
            onControl={(next) => control.mutate(next)}
          />
        </TabsContent>

        <TabsList className="h-14 w-full shrink-0 rounded-none border-t pb-[env(safe-area-inset-bottom)]">
          <TabsTrigger value="songs" className={TAB_TRIGGER_CLASS}>
            <MusicIcon aria-hidden="true" />
            {t('party.tabs.songs')}
          </TabsTrigger>
          <TabsTrigger value="queue" className={TAB_TRIGGER_CLASS}>
            <ListMusicIcon aria-hidden="true" />
            {t('party.tabs.queue', { value1: entries.length })}
          </TabsTrigger>
          <TabsTrigger value="requests" className={TAB_TRIGGER_CLASS}>
            <DownloadIcon aria-hidden="true" />
            {t('party.tabs.requests')}
          </TabsTrigger>
          <TabsTrigger value="remote" className={TAB_TRIGGER_CLASS}>
            <SlidersHorizontalIcon aria-hidden="true" />
            {t('party.tabs.remote')}
          </TabsTrigger>
        </TabsList>
      </Tabs>
    </div>
  );
}

/** The guest's phone: join once, then pick songs and follow the queue. */
export function PartyGuestPage() {
  useTranslation();
  const [searchParams] = useSearchParams();
  const invitePin = searchParams.get('pin') ?? '';
  const { data: party } = usePartyQuery();
  const { session, join, joining, joinError, leave } = usePartyGuest(invitePin);

  if (party?.enabled === false) {
    return (
      <p className="px-4 py-10 text-center text-sm text-muted-foreground">
        {t('party.errors.disabled')}
      </p>
    );
  }
  if (session.status === 'checking') {
    return (
      <output className="flex h-dvh items-center justify-center">
        <Spinner />
        <span className="sr-only">{t('common.loading')}</span>
      </output>
    );
  }
  if (session.status === 'signed-out') {
    return (
      <GuestJoinForm invitePin={invitePin} joining={joining} error={joinError} onJoin={join} />
    );
  }

  return <GuestLobby token={session.token} guest={session.guest} party={party} onLeave={leave} />;
}
