import { canAdminister } from '@/bridge/account';
import { useDialog } from '@/features/menu/hooks/use-dialog';
import { SongRequestPanel } from '@/features/song-requests/components/song-request-panel';
import { WatchedPlaylists } from '@/features/song-requests/components/watched-playlists';
import { useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/shared/components/ui/dialog';

export const RequestSongDialog = () => {
  const { t } = useTranslation();
  const { mode, close } = useDialog();
  const open = mode === 'request-song';

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('songRequests.title')}</DialogTitle>
          <DialogDescription>{t('songRequests.description')}</DialogDescription>
        </DialogHeader>

        {open && <SongRequestPanel audience="host" />}
        {open && canAdminister() && <WatchedPlaylists />}

        <DialogFooter>
          <Button variant="outline" onClick={close}>
            {t('common.actions.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
