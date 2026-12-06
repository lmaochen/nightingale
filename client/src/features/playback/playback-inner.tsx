/**
 * Playback session: audio engine, visual background, lyrics HUD, and pause overlay.
 * Route shell (`Playback`) keys this session so state resets for every queued entry.
 *
 * `PlaybackInner` itself is the provider shell; `PlaybackLayout` is the
 * presentational tree that consumes the playback contexts via hooks.
 */

import { useCallback } from 'react';

import type { PlaybackOptions, PlaybackProgress } from '@/bridge/playback-remote';
import type { PlaybackPlayer } from '@/bridge/playback-session';
import type { PlaybackCommand, PlaybackStatus } from '@/bridge/playback-status';
import { isTauri } from '@/bridge/runtime';
import { PartyReactions } from '@/features/party/components/party-reactions';
import { PartyTicker } from '@/features/party/components/party-ticker';
import { useNextSongPrewarm } from '@/features/party/hooks/use-next-song-prewarm';
import { usePartyStage } from '@/features/party/hooks/use-party-stage';
import { usePlaybackQueueQuery } from '@/features/playback-queue/use-playback-queue';
import { Background } from '@/features/playback/components/background';
import { ResultDialog } from '@/features/playback/components/dialogs/result';
import { LineFeedback } from '@/features/playback/components/line-feedback';
import { LyricsDisplay } from '@/features/playback/components/lyrics-display';
import { PauseOverlay } from '@/features/playback/components/pause-overlay';
import { PitchGraph } from '@/features/playback/components/pitch-graph';
import { PlaybackHud } from '@/features/playback/components/playback-hud';
import {
  isPitchGuideTheme,
  isPixabayTheme,
  themeKey,
  themeName,
} from '@/features/playback/components/theme';
import { usePlaybackInput, usePlaybackResult } from '@/features/playback/hooks';
import { usePerformanceTracking } from '@/features/playback/hooks/use-performance-tracking';
import { usePlaybackConfigPersist } from '@/features/playback/hooks/use-playback-config-persist';
import { usePlaybackRemote } from '@/features/playback/hooks/use-playback-remote';
import {
  usePlaybackRemoteControls,
  usePlaybackRemotePublisher,
} from '@/features/playback/hooks/use-playback-remote-controls';
import {
  clampPlaybackScale,
  PLAYBACK_SCALE_MAX,
  PLAYBACK_SCALE_MIN,
} from '@/features/playback/lib/display-scale';
import { playbackActions, playbackExitLabelKey } from '@/features/playback/lib/playback-actions';
import { FLAVORS, videoFlavorLabel } from '@/features/playback/lib/video-flavor';
import {
  PlaybackProviders,
  usePlaybackMicActions,
  usePlaybackMicState,
  usePlaybackThemeActions,
  usePlaybackThemeState,
  usePlaybackTranscriptActions,
  usePlaybackTranscriptState,
  usePlaybackTransportActions,
  usePlaybackTransportState,
} from '@/features/playback/providers';
import { usePlaybackStartupState } from '@/features/playback/providers/playback-startup-context';
import { findCurrentSegment, lyricGapSkipTarget } from '@/features/playback/utils/lyrics-gap';
import {
  LYRICS_HORIZONTAL_POSITIONS,
  LYRICS_VERTICAL_POSITIONS,
} from '@/features/settings/components/constants';
import { t } from '@/i18n';
import type { AppConfig } from '@/types/AppConfig';
import type { Song } from '@/types/Song';

const noBreakdown = (): null => null;

type PlaybackInnerProps = {
  song: Song;
  config: AppConfig | null;
  queuePlayback: boolean;
  sessionPlayback: boolean;
  players?: readonly PlaybackPlayer[];
  /** Started by the party booth, which takes the screen back afterwards. */
  booth?: boolean;
  /** Party guest who requested the song. */
  singer?: string;
};

type PlaybackLayoutProps = PlaybackInnerProps;

function displaySettings(config: AppConfig | null) {
  return {
    lyricsVerticalPosition: config?.lyrics_vertical_position ?? 'bottom',
    lyricsHorizontalPosition: config?.lyrics_horizontal_position ?? 'center',
    lyricsScale: config?.lyrics_scale ?? config?.lyrics_font_scale,
    pitchGraphScale: config?.pitch_graph_scale,
    lyricsRomanizationMode: config?.lyrics_romanization_mode ?? 'enabled',
  };
}

function PlaybackLayout({
  song,
  config,
  queuePlayback,
  sessionPlayback,
  players,
  booth = false,
  singer,
}: PlaybackLayoutProps) {
  const {
    isReady,
    isBooting,
    paused,
    isPlaying,
    duration,
    guideVolume,
    guideAvailable,
    stemsReady,
    bootStage,
    decodeFormat,
  } = usePlaybackTransportState();
  const {
    getCurrentTime,
    subscribe,
    seek,
    setGuideVolume,
    handlePause,
    handleContinue,
    handleExit,
  } = usePlaybackTransportActions();
  const transcript = usePlaybackTranscriptState();
  const { segments } = transcript;
  const transcriptActions = usePlaybackTranscriptActions();
  const { started } = usePlaybackStartupState();
  const { theme, themes, videoFlavor } = usePlaybackThemeState();
  const themeActions = usePlaybackThemeActions();
  const mic = usePlaybackMicState();
  const micActions = usePlaybackMicActions();
  const persistConfig = usePlaybackConfigPersist(config);
  const { data: queueEntries = [] } = usePlaybackQueueQuery();
  const {
    lyricsVerticalPosition,
    lyricsHorizontalPosition,
    lyricsScale,
    pitchGraphScale,
    lyricsRomanizationMode,
  } = displaySettings(config);
  const hudPosition = lyricsVerticalPosition === 'top' ? 'bottom' : 'top';
  const tickerClassName =
    lyricsVerticalPosition === 'bottom'
      ? 'w-full shrink-0 self-center'
      : 'absolute inset-x-4 bottom-8 z-20 mx-auto';
  const ticker = booth ? <PartyTicker singer={singer} className={tickerClassName} /> : null;
  const sessionWindowControls = sessionPlayback && isTauri;
  const performanceMode = config?.playback_performance_mode ?? false;
  const showPitchGraph = (config?.playback_show_pitch_graph ?? true) && !performanceMode;
  const configuredDecodeLabel =
    config?.playback_audio_decode_mode === 'server_pcm' ? 'WAV (server_pcm)' : 'MP3 (client_mp3)';
  const decodeLabel =
    decodeFormat === 'wav'
      ? 'WAV (server_pcm)'
      : decodeFormat === 'mp3'
        ? 'MP3 (client_mp3)'
        : configuredDecodeLabel;
  const lineFeedback = config?.playback_line_feedback === true;
  const resultBreakdown = config?.playback_result_breakdown === true;
  const performance = usePerformanceTracking(segments, lineFeedback || resultBreakdown);
  const result = usePlaybackResult(
    song,
    queuePlayback,
    players ?? [],
    booth ? { singer, showResults: resultBreakdown } : null,
    resultBreakdown ? performance.breakdownFor : noBreakdown,
  );

  usePartyStage({ fileHash: song.file_hash, title: song.title, artist: song.artist, singer });
  useNextSongPrewarm(booth ? queueEntries.at(0)?.song.file_hash : undefined);
  usePlaybackInput(config, !result.open);

  // One state object feeds the host modals and the phone remote, so both offer
  // exactly the same actions.
  const status: PlaybackStatus = {
    active: true,
    paused,
    finished: result.open,
    hasNext: result.onNext !== undefined,
    sessionPlayback,
  };
  const actions = playbackActions(status);
  const { skipToNext } = result;
  const skipSong = useCallback(() => (skipToNext ?? handleExit)(), [skipToNext, handleExit]);
  const runCommand = useCallback(
    (command: PlaybackCommand) => {
      switch (command) {
        case 'pause':
          handlePause();
          return;
        case 'resume':
          handleContinue();
          return;
        case 'next':
          skipSong();
          return;
        case 'exit':
          handleExit();
      }
    },
    [handleExit, handleContinue, handlePause, skipSong],
  );

  usePlaybackRemote(status, {
    pause: handlePause,
    resume: handleContinue,
    next: skipSong,
    exit: handleExit,
  });

  // The phone mirrors this snapshot: position and time-derived skip flags are
  // read live, everything else follows the host providers directly.
  const readProgress = (): PlaybackProgress => {
    const position = Math.max(0, getCurrentTime());
    const line = segments.length > 0 ? findCurrentSegment(segments, position, 0) : -1;

    return {
      active: true,
      playing: isPlaying,
      paused,
      finished: result.open,
      hasNext: result.onNext !== undefined,
      sessionPlayback,
      positionMs: Math.round(position * 1000),
      durationMs: Math.round(duration * 1000),
      skipIntro: position < transcript.firstSegmentStart - transcript.introSkipLeadSec,
      skipOutro: !result.open && position > transcript.lastSegmentEnd + 1,
      skipGap: lyricGapSkipTarget(segments, position) !== null,
      previousLineMs: line > 0 ? Math.round(segments[line - 1].start * 1000) : null,
      nextLineMs:
        line >= 0 && line < segments.length - 1
          ? Math.round(segments[line + 1].start * 1000)
          : null,
    };
  };

  const remoteOptions: PlaybackOptions = {
    guideVolume,
    guideAvailable,
    multiplayer: mic.multiplayer,
    micEnabled: mic.micUserEnabled,
    micMonitorEnabled: mic.micMonitorUserEnabled,
    selectedMicId: mic.selectedMicId,
    microphones: mic.devices.map(({ deviceId, label }) => ({ deviceId, label })),
    themes: themes.map((candidate) => ({
      key: themeKey(candidate),
      label:
        candidate.kind === 'pixabay'
          ? t('playback.theme.pixabayVideo')
          : themeName(candidate, videoFlavor),
    })),
    themeKey: themeKey(theme),
    flavors: FLAVORS.map((flavor) => ({ key: flavor, label: videoFlavorLabel(flavor) })),
    flavorKey: videoFlavor,
    flavorAvailable: isPixabayTheme(theme),
    lyricsVertical: LYRICS_VERTICAL_POSITIONS.map(({ value, label }) => ({
      key: value,
      label: t(label),
    })),
    lyricsVerticalKey: lyricsVerticalPosition,
    lyricsHorizontal: LYRICS_HORIZONTAL_POSITIONS.map(({ value, label }) => ({
      key: value,
      label: t(label),
    })),
    lyricsHorizontalKey: lyricsHorizontalPosition,
    lyricsScale: clampPlaybackScale(lyricsScale),
    lyricsScaleMin: PLAYBACK_SCALE_MIN,
    lyricsScaleMax: PLAYBACK_SCALE_MAX,
  };

  usePlaybackRemotePublisher(readProgress, remoteOptions, subscribe);

  usePlaybackRemoteControls((control) => {
    switch (control.type) {
      case 'seek':
        seek(Math.max(0, Math.min(duration, control.positionMs / 1000)));
        return;
      case 'skip-intro':
        transcriptActions.handleSkipIntro();
        return;
      case 'skip-outro':
        transcriptActions.handleSkipOutro();
        return;
      case 'skip-gap':
        transcriptActions.handleSkipGap();
        return;
      case 'set-guide-volume': {
        const volume = Math.max(0, Math.min(1, control.volume));
        setGuideVolume(volume);
        persistConfig({ guide_volume: volume });
        return;
      }
      case 'toggle-mic':
        micActions.handleToggleMic();
        return;
      case 'select-mic':
        micActions.selectMic(control.deviceId);
        return;
      case 'toggle-monitoring':
        micActions.handleToggleMicMonitor();
        return;
      case 'select-theme':
        themeActions.selectTheme(control.key);
        return;
      case 'select-flavor':
        themeActions.selectFlavor(control.key);
        return;
      case 'select-lyrics-vertical':
        persistConfig({ lyrics_vertical_position: control.key });
        return;
      case 'select-lyrics-horizontal':
        persistConfig({ lyrics_horizontal_position: control.key });
        return;
      case 'set-lyrics-scale':
        persistConfig({ lyrics_scale: clampPlaybackScale(control.scale) });
        return;
    }
  });

  return (
    <div className="fixed inset-0 overflow-hidden bg-black" style={{ contain: 'strict' }}>
      <Background />

      {(isBooting || !isReady || !started) && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/80">
          <div className="rounded-md border border-white/20 bg-black/70 px-4 py-3 text-center">
            <p className="text-sm uppercase tracking-[0.18em] text-white/65">Preparing Playback</p>
            <p className="mt-1 text-xs text-white/75">Loading stems, audio, and visuals...</p>
            <p className="mt-2 text-xs text-white/85">
              Preparing: {song.title || 'Unknown title'} - {song.artist || 'Unknown artist'}
            </p>
            <p className="mt-2 text-[11px] text-white/60">
              Stems: {stemsReady ? 'ready' : 'loading'} | Audio: {isReady ? 'ready' : 'decoding'} |{' '}
              Stage: {bootStage}
            </p>
            <p className="mt-1 text-[11px] text-white/60">Audio decode: {decodeLabel}</p>
            {singer === undefined ? null : (
              <p className="mt-2 text-sm text-white">
                {t('party.stage.singer', { value1: singer })}
              </p>
            )}
          </div>
        </div>
      )}

      {isReady && !isBooting && (
        <>
          <PlaybackHud
            title={song.title}
            artist={song.artist}
            config={config}
            position={hudPosition}
            windowControls={sessionWindowControls}
          />
          {showPitchGraph && !isPitchGuideTheme(theme) && (
            <PitchGraph series={mic.series} position={hudPosition} scale={pitchGraphScale} />
          )}
          <LyricsDisplay
            segments={segments}
            verticalPosition={lyricsVerticalPosition}
            horizontalPosition={lyricsHorizontalPosition}
            scale={lyricsScale}
            romanizationMode={lyricsRomanizationMode}
            header={
              lineFeedback ? (
                <LineFeedback
                  players={mic.players}
                  progress={performance.progress}
                  multiplayer={mic.multiplayer}
                />
              ) : null
            }
            footer={lyricsVerticalPosition === 'bottom' ? ticker : null}
          />
          {lyricsVerticalPosition === 'center' ? ticker : null}
          <PartyReactions lyricsSide={lyricsHorizontalPosition} />
        </>
      )}

      <PauseOverlay open={paused && !result.open} actions={actions} onCommand={runCommand} />

      <ResultDialog
        open={result.open}
        results={result.results}
        song={song}
        scores={result.scores}
        nextPending={result.nextPending}
        exitLabel={t(playbackExitLabelKey(status))}
        autoContinue={config?.auto_continue_queue === true}
        onAutoContinueChange={(next) => persistConfig({ auto_continue_queue: next })}
        autoExit={result.autoExit}
        onBack={result.onBack}
        onNext={result.autoExit ? undefined : result.onNext}
      />
    </div>
  );
}

export function PlaybackInner({
  song,
  config,
  queuePlayback,
  sessionPlayback,
  players,
  booth = false,
  singer,
}: PlaybackInnerProps) {
  return (
    <PlaybackProviders song={song} config={config} players={players} exitTo={booth ? '/host' : '/'}>
      <PlaybackLayout
        song={song}
        config={config}
        queuePlayback={queuePlayback}
        sessionPlayback={sessionPlayback}
        players={players}
        booth={booth}
        singer={singer}
      />
    </PlaybackProviders>
  );
}
