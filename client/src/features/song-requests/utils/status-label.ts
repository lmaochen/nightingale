import type { SongRequestStatus } from '@/bridge/song-requests';
import type { TranslationKey, useTranslation } from '@/i18n';

const STATUS_KEYS = {
  queued: 'songRequests.status.queued',
  preparing: 'songRequests.status.preparing',
  matching: 'songRequests.status.matching',
  downloading: 'songRequests.status.downloading',
  done: 'songRequests.status.done',
} satisfies Record<Exclude<SongRequestStatus['state'], 'failed'>, TranslationKey>;

export const statusLabel = (
  status: SongRequestStatus,
  t: ReturnType<typeof useTranslation>['t'],
): string =>
  status.state === 'failed'
    ? t('songRequests.status.failed', { message: status.message })
    : t(STATUS_KEYS[status.state]);
