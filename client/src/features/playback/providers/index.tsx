/**
 * Composite playback provider tree. Order matters: theme/mic/transcript all
 * read from transport, and mic also needs theme indirectly via the song.
 */

import type { ReactNode } from 'react';

import type { PlaybackPlayer } from '@/bridge/playback-session';
import { isSpokenWordGenre } from '@/features/playback/utils/genre';
import type { AppConfig } from '@/types/AppConfig';
import type { Song } from '@/types/Song';

import { PlaybackMicProvider } from './playback-mic-context';
import { PlaybackStartupProvider } from './playback-startup-provider';
import { PlaybackThemeProvider } from './playback-theme-context';
import { PlaybackTranscriptProvider } from './playback-transcript-context';
import { PlaybackTransportProvider } from './playback-transport-context';

type PlaybackProvidersProps = {
  song: Song;
  config: AppConfig | null;
  players?: readonly PlaybackPlayer[];
  /** Route a single-window playback returns to when it exits. */
  exitTo?: string;
  children: ReactNode;
};

const decodeSettings = (config: AppConfig | null) => ({
  performanceMode: config?.playback_performance_mode ?? false,
  stickyPredecode: config?.playback_sticky_predecode ?? false,
  fastStartInstrumentalFirst: config?.playback_fast_start_instrumental_first ?? false,
});

const transportSettings = (config: AppConfig | null) => ({
  initialGuideVolume: config?.guide_volume ?? 0.3,
  initialMasterVolume: config?.master_volume ?? 1,
  ...decodeSettings(config),
});

export function PlaybackProviders({
  song,
  config,
  players,
  exitTo = '/',
  children,
}: PlaybackProvidersProps) {
  return (
    <PlaybackTransportProvider
      fileHash={song.file_hash}
      exitTo={exitTo}
      {...transportSettings(config)}
    >
      <PlaybackThemeProvider song={song} config={config}>
        <PlaybackTranscriptProvider fileHash={song.file_hash}>
          <PlaybackMicProvider
            config={config}
            players={players}
            rhythmScoring={
              config?.playback_rhythm_scoring === true && isSpokenWordGenre(song.genre)
            }
          >
            <PlaybackStartupProvider>{children}</PlaybackStartupProvider>
          </PlaybackMicProvider>
        </PlaybackTranscriptProvider>
      </PlaybackThemeProvider>
    </PlaybackTransportProvider>
  );
}

export {
  PlaybackTransportProvider,
  usePlaybackTransportActions,
  usePlaybackTransportState,
  type PlaybackTransportActions,
  type PlaybackTransportState,
} from './playback-transport-context';

export { PlaybackStartupProvider } from './playback-startup-provider';

export {
  PlaybackThemeProvider,
  usePlaybackThemeActions,
  usePlaybackThemeState,
  type PlaybackThemeActions,
  type PlaybackThemeState,
} from './playback-theme-context';

export {
  PlaybackMicProvider,
  usePlaybackMicActions,
  usePlaybackMicState,
  type PlaybackMicActions,
  type PlaybackMicState,
  type PlaybackPlayerMicState,
} from './playback-mic-context';

export {
  PlaybackTranscriptProvider,
  usePlaybackTranscriptActions,
  usePlaybackTranscriptState,
  type PlaybackTranscriptActions,
  type PlaybackTranscriptState,
} from './playback-transcript-context';
