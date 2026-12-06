import { t, tp } from '@/i18n';

const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;

export const formatEta = (seconds: number): string => {
  if (seconds < SECONDS_PER_MINUTE) {
    return t('library.songStatus.etaUnderMinute');
  }
  const minutes = Math.ceil(seconds / SECONDS_PER_MINUTE);
  if (minutes < MINUTES_PER_HOUR) {
    return tp('library.songStatus.etaMinutes', minutes);
  }
  return t('library.songStatus.etaHours', {
    hours: Math.floor(minutes / MINUTES_PER_HOUR),
    minutes: minutes % MINUTES_PER_HOUR,
  });
};
