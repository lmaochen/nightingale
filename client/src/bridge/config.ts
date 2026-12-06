import type { AppConfig } from '@/types/AppConfig';

import { updateMicEcho, updateMicMonitorGain } from './microphone';
import { invoke } from './runtime';

export function getPreloadedConfig(): AppConfig | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }

  return window.__NIGHTINGALE_APP_CONFIG__;
}

export const loadConfig = async (): Promise<AppConfig> => {
  return await invoke<AppConfig>('load_config');
};

export const saveConfig = async (config: AppConfig): Promise<AppConfig> => {
  const saved = await invoke<AppConfig>('save_config', { config });

  if (saved.mic_monitor_gain !== null) {
    updateMicMonitorGain(saved.mic_monitor_gain);
  }
  updateMicEcho(saved.mic_echo === true);

  return saved;
};

export const analyzerSetupRefreshNeeded = async (): Promise<boolean> => {
  return await invoke<boolean>('analyzer_setup_refresh_needed');
};
