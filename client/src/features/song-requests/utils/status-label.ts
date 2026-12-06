import {
  isSongRequestActive,
  type SongRequestJob,
  type SongRequestStatus,
} from '@/bridge/song-requests';
import type { TranslationKey, useTranslation } from '@/i18n';
import { formatEta } from '@/shared/utils/format-eta';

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

export const jobLabel = (
  job: SongRequestJob,
  t: ReturnType<typeof useTranslation>['t'],
): string => {
  const status = statusLabel(job.status, t);
  return isSongRequestActive(job.status) && job.eta_seconds !== null
    ? t('songRequests.withEta', { status, eta: formatEta(job.eta_seconds) })
    : status;
};

export const allDoneIn = (jobs: readonly SongRequestJob[]): number | null => {
  const active = jobs.filter((job) => isSongRequestActive(job.status));
  if (active.length === 0) {
    return null;
  }
  let latest = 0;
  for (const job of active) {
    if (job.eta_seconds === null) {
      return null;
    }
    latest = Math.max(latest, job.eta_seconds);
  }
  return latest;
};
