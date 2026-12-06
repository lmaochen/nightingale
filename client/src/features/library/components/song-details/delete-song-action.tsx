import { useQueryClient } from '@tanstack/react-query';
import { Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { deleteRequestedSong } from '@/bridge/song-requests';
import { t } from '@/i18n';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/shared/components/ui/alert-dialog';
import { Separator } from '@/shared/components/ui/separator';
import { useConfig } from '@/shared/config/use-config';
import { SONGS, SONGS_META } from '@/shared/query-keys';
import type { LibrarySource } from '@/types/LibrarySource';
import type { Song } from '@/types/Song';

import { ActionItem } from './action-item';

const REQUESTS_FOLDER = 'Requests';

/** Only songs Nightingale downloaded itself can be deleted from the app. */
function isRequestedSong(song: Song, source: LibrarySource | null | undefined): boolean {
  if (source?.kind !== 'folder' || song.origin.kind !== 'local_file') {
    return false;
  }
  const root = source.path.replace(/[\\/]+$/, '');
  return ['/', '\\'].some((separator) =>
    song.path.startsWith(`${root}${separator}${REQUESTS_FOLDER}${separator}`),
  );
}

export function DeleteSongAction({ song, onDeleted }: { song: Song; onDeleted: () => void }) {
  const queryClient = useQueryClient();
  const { data: config } = useConfig();
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);

  if (!isRequestedSong(song, config?.library_source)) {
    return null;
  }

  const remove = async (): Promise<void> => {
    setDeleting(true);
    try {
      await deleteRequestedSong(song.file_hash);
      toast.info(t('library.songActions.songDeleted', { title: song.title }));
      setConfirming(false);
      onDeleted();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: SONGS }),
        queryClient.invalidateQueries({ queryKey: SONGS_META }),
      ]);
    } catch (error) {
      toast.error(
        t('library.songActions.deleteFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <Separator className="my-1" />
      <ActionItem
        icon={Trash2Icon}
        title="library.songDetails.songActions.deleteSong"
        description="library.songDetails.songActions.deleteSongDescription"
        destructive
        onClick={() => setConfirming(true)}
      />
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('library.songDetails.deleteSong.title', { title: song.title })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('library.songDetails.deleteSong.description')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>{t('common.actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault();
                void remove();
              }}
            >
              {t('library.songDetails.songActions.deleteSong')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
