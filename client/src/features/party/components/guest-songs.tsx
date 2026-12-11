import { useInfiniteQuery } from '@tanstack/react-query';
import { CheckIcon, MusicIcon, PlusIcon, SearchIcon, XIcon } from 'lucide-react';
import { Fragment, useEffect, useRef, useState } from 'react';

import { loadSongs } from '@/bridge/songs';
import { AlbumArt } from '@/features/library/components/song/album-art';
import { t, useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import { Empty, EmptyDescription, EmptyMedia } from '@/shared/components/ui/empty';
import { Input } from '@/shared/components/ui/input';
import { SONGS } from '@/shared/query-keys';
import { cn } from '@/shared/utils/cn';
import type { LibraryMenuFilters } from '@/types/LibraryMenuFilters';
import type { Song } from '@/types/Song';
import type { SongSort } from '@/types/SongSort';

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
  source_id: null,
};

type Order = 'artist' | 'title';

const ORDERS: readonly Order[] = ['artist', 'title'];

const ORDER_SORT: Record<Order, SongSort[]> = {
  artist: [
    { column: 'artist', direction: 'ascending' },
    { column: 'title', direction: 'ascending' },
  ],
  title: [{ column: 'title', direction: 'ascending' }],
};

const orderLabel = (order: Order): string =>
  order === 'artist' ? t('library.columns.artist') : t('library.columns.song');

/** The heading a song is listed under: its artist, or its title's first letter. */
function groupOf(song: Song, order: Order): string {
  if (order === 'artist') {
    return song.artist;
  }

  const initial = (Array.from(song.title.trim())[0] ?? '').toLocaleUpperCase();

  return /\p{L}/u.test(initial) ? initial : '#';
}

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
  const [order, setOrder] = useState<Order>('artist');
  const search = term.trim();

  const sentinelRef = useRef<HTMLLIElement>(null);

  const { data, isFetching, isError, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useInfiniteQuery({
      queryKey: [...SONGS, 'party-guest', search, order],
      queryFn: ({ pageParam = 0 }: { pageParam?: number }) =>
        loadSongs({
          search: search === '' ? null : search,
          filters: QUEUEABLE,
          sort: ORDER_SORT[order],
          skip: pageParam,
          take: PAGE_SIZE,
        }),
      getNextPageParam: (lastPage, allPages) => {
        const loaded = allPages.reduce((sum, page) => sum + page.processed.length, 0);
        return loaded < lastPage.processed_count ? loaded : undefined;
      },
      keepPreviousData: true,
    });
  const songs = data?.pages.flatMap((page) => page.processed) ?? [];

  useEffect(() => {
    const element = sentinelRef.current;
    if (!element) {
      return undefined;
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting && hasNextPage === true && !isFetchingNextPage) {
          void fetchNextPage();
        }
      },
      { rootMargin: '200px' },
    );

    observer.observe(element);
    return () => observer.disconnect();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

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
          className="h-11 rounded-full pr-11 pl-9 text-base [&::-webkit-search-cancel-button]:hidden"
          type="search"
          autoComplete="off"
        />
        {term === '' ? null : (
          <Button
            variant="ghost"
            size="icon-lg"
            className="absolute top-1/2 right-0.5 size-10 -translate-y-1/2 rounded-full"
            aria-label={t('remote.queue.clearSearch')}
            onClick={() => setTerm('')}
          >
            <XIcon />
          </Button>
        )}
      </div>

      <div className="flex gap-1.5 py-1">
        {ORDERS.map((option) => (
          <Button
            key={option}
            variant={option === order ? 'default' : 'secondary'}
            className="h-9 rounded-full px-4 text-sm"
            aria-pressed={option === order}
            onClick={() => setOrder(option)}
          >
            {orderLabel(option)}
          </Button>
        ))}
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
          {songs.map((song, index) => {
            const queued = queuedHashes.has(song.file_hash);
            const group = groupOf(song, order);
            const startsGroup = index === 0 || groupOf(songs[index - 1], order) !== group;

            return (
              <Fragment key={song.file_hash}>
                {startsGroup ? (
                  <li className="sticky top-0 z-10 -mx-4 truncate bg-background px-4 py-1.5 text-xs font-semibold tracking-wide text-primary">
                    {group}
                  </li>
                ) : null}
                <li className="flex items-center gap-3 py-2.5">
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
              </Fragment>
            );
          })}
          {hasNextPage === true ? (
            <li ref={sentinelRef} className="h-px" aria-hidden="true" />
          ) : null}
        </ul>
      )}
    </div>
  );
}
