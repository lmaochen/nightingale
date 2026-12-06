import { useQuery } from '@tanstack/react-query';
import { CheckIcon, MusicIcon, PlusIcon, SearchIcon } from 'lucide-react';
import { useState } from 'react';

import { loadSongs } from '@/bridge/songs';
import { AlbumArt } from '@/features/library/components/song/album-art';
import { t, useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import { Empty, EmptyDescription, EmptyMedia } from '@/shared/components/ui/empty';
import { Input } from '@/shared/components/ui/input';
import { SONGS } from '@/shared/query-keys';
import { cn } from '@/shared/utils/cn';
import type { LibraryMenuFilters } from '@/types/LibraryMenuFilters';

const PAGE_SIZE = 50;

// Only analyzed songs can be sung, so the rest are not offered.
const QUEUEABLE: LibraryMenuFilters = {
  artist: null,
  album: null,
  genre: null,
  playlist: null,
  query: null,
  status: 'analyzed',
  transcript_source: null,
  search: null,
  folder: null,
};

function emptyMessage(failed: boolean, loading: boolean): string {
  if (failed) {
    return t('party.songs.unavailable');
  }

  return loading ? t('common.loading') : t('remote.queue.noResults');
}

type GuestSongsProps = {
  queuedHashes: ReadonlySet<string>;
  addingHash: string | null;
  onAdd: (fileHash: string) => void;
};

/** Browse or search the host's library and put a song in the queue. */
export function GuestSongs({ queuedHashes, addingHash, onAdd }: GuestSongsProps) {
  useTranslation();
  const [term, setTerm] = useState('');
  const search = term.trim();

  const { data, isFetching, isError } = useQuery({
    queryKey: [...SONGS, 'party-guest', search],
    queryFn: () =>
      loadSongs({
        search: search === '' ? null : search,
        filters: QUEUEABLE,
        sort: null,
        skip: 0,
        take: PAGE_SIZE,
      }),
    keepPreviousData: true,
  });
  const songs = data?.processed ?? [];

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1">
      <div className="relative">
        <SearchIcon
          className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          value={term}
          onChange={(event) => setTerm(event.target.value)}
          placeholder={t('remote.queue.searchPlaceholder')}
          aria-label={t('remote.queue.searchPlaceholder')}
          className="h-11 rounded-full pl-9 text-base"
          type="search"
          autoComplete="off"
        />
      </div>

      {songs.length === 0 ? (
        <Empty>
          <EmptyMedia variant="icon">
            <MusicIcon aria-hidden="true" />
          </EmptyMedia>
          <EmptyDescription className="text-sm">
            {emptyMessage(isError, isFetching)}
          </EmptyDescription>
        </Empty>
      ) : (
        <ul className="-mx-4 min-h-0 flex-1 divide-y divide-border/60 overflow-y-auto overscroll-contain px-4">
          {songs.map((song) => {
            const queued = queuedHashes.has(song.file_hash);

            return (
              <li key={song.file_hash} className="flex items-center gap-3 py-2.5">
                <AlbumArt song={song} className="size-12 rounded-md" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{song.title}</p>
                  <p className="truncate text-xs text-muted-foreground">{song.artist}</p>
                </div>
                <Button
                  variant={queued ? 'ghost' : 'secondary'}
                  size="icon-lg"
                  className={cn(
                    'size-10 rounded-full',
                    queued && 'text-primary disabled:opacity-100',
                  )}
                  disabled={queued || addingHash === song.file_hash}
                  aria-label={
                    queued
                      ? t('party.songs.queuedLabel', { value1: song.title })
                      : t('remote.queue.addLabel', { value1: song.title })
                  }
                  onClick={() => onAdd(song.file_hash)}
                >
                  {queued ? <CheckIcon /> : <PlusIcon />}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
