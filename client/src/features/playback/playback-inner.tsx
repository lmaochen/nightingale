/**
 * Playback session: audio engine, visual background, lyrics HUD, and pause overlay.
 * Route shell (`Playback`) keys this session so state resets for every queued entry.
 *
 * `PlaybackInner` itself is the provider shell; `PlaybackLayout` is the
 * presentational tree that consumes the playback contexts via hooks.
 */

import { useCallback, useEffect, useRef } from 'react';

import { isTauri } from '@/bridge/runtime';
import { Background } from '@/features/playback/components/background';
import { ResultDialog } from '@/features/playback/components/dialogs/result';
import { LyricsDisplay } from '@/features/playback/components/lyrics-display';
import { PauseOverlay } from '@/features/playback/components/pause-overlay';
import { PitchGraph } from '@/features/playback/components/pitch-graph';
import { PlaybackHud } from '@/features/playback/components/playback-hud';
import { usePlaybackInput, usePlaybackResult } from '@/features/playback/hooks';
import { useJukeboxSession } from '@/features/playback/hooks/use-jukebox-session';
import {
  PlaybackProviders,
  usePlaybackMicState,
  usePlaybackThemeActions,
  usePlaybackThemeState,
  usePlaybackTranscriptActions,
  usePlaybackTranscriptState,
  usePlaybackTransportActions,
  usePlaybackTransportState,
} from '@/features/playback/providers';
import type { AppConfig } from '@/types/AppConfig';
import type { Song } from '@/types/Song';

const KARAOKE_JOIN_INTENT_KEY = 'nightingale.karaoke.join-intent';

function isHostBoothIntentActive(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  try {
    const raw = window.localStorage.getItem(KARAOKE_JOIN_INTENT_KEY);
    if (!raw) {
      return false;
    }
    const parsed = JSON.parse(raw) as { asHost?: unknown };
    return parsed.asHost === true;
  } catch {
    return false;
  }
}

export type PlaybackInnerProps = {
  song: Song;
  config: AppConfig | null;
  queuePlayback: boolean;
  sessionPlayback: boolean;
};

type PlaybackLayoutProps = PlaybackInnerProps;

function displaySettings(config: AppConfig | null) {
  return {
    lyricsVerticalPosition: config?.lyrics_vertical_position ?? 'bottom',
    lyricsHorizontalPosition: config?.lyrics_horizontal_position ?? 'center',
    lyricsScale: config?.lyrics_scale ?? config?.lyrics_font_scale,
    pitchGraphScale: config?.pitch_graph_scale,
  };
}

function PlaybackLayout({ song, config, queuePlayback, sessionPlayback }: PlaybackLayoutProps) {
  const {
    isReady,
    isBooting,
    isFinished,
    paused,
    guideVolume,
    stemsReady,
    bootStage,
    decodeFormat,
  } = usePlaybackTransportState();
  const { handleContinue, handleExit, handlePause, setGuideVolume } = usePlaybackTransportActions();
  const { themeIndex } = usePlaybackThemeState();
  const { setThemeIndex } = usePlaybackThemeActions();
  const { segments } = usePlaybackTranscriptState();
  const { handleSkipIntro, handleSkipOutro } = usePlaybackTranscriptActions();
  const { series } = usePlaybackMicState();
  const { snapshot, actions } = useJukeboxSession({ autoJoinPersistedIntent: false });
  const skipIntroSignalRef = useRef(0);
  const skipOutroSignalRef = useRef(0);
  const clearedFinishedSongRef = useRef(false);
  const { lyricsVerticalPosition, lyricsHorizontalPosition, lyricsScale, pitchGraphScale } =
    displaySettings(config);
  const hudPosition = lyricsVerticalPosition === 'top' ? 'bottom' : 'top';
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
  const showExitHostButton = isHostBoothIntentActive();

  usePlaybackInput(config);
  const result = usePlaybackResult(song, queuePlayback);

  const handleExitHost = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem(KARAOKE_JOIN_INTENT_KEY);
    }
    actions.leave();
    handleExit();
  }, [actions, handleExit]);

  useEffect(() => {
    if (!isFinished) {
      clearedFinishedSongRef.current = false;
      return;
    }
    if (clearedFinishedSongRef.current) {
      return;
    }
    if (!isHostBoothIntentActive()) {
      return;
    }
    clearedFinishedSongRef.current = true;
    actions.patchPlayback({
      currentSong: null,
      paused: false,
      positionMs: 0,
    });
  }, [actions, isFinished]);

  useEffect(() => {
    if (!isReady || !snapshot) {
      return;
    }
    if (snapshot.paused && !paused) {
      handlePause();
      return;
    }
    if (!snapshot.paused && paused) {
      handleContinue();
    }
  }, [handleContinue, handlePause, isReady, paused, snapshot]);

  useEffect(() => {
    if (!isReady || !snapshot) {
      return;
    }
    const target = snapshot.guide_volume;
    if (typeof target !== 'number') {
      return;
    }
    if (Math.abs(target - guideVolume) < 0.01) {
      return;
    }
    setGuideVolume(Math.max(0, Math.min(1, target)));
  }, [guideVolume, isReady, setGuideVolume, snapshot]);

  useEffect(() => {
    if (!isReady || !snapshot) {
      return;
    }
    if (typeof snapshot.theme !== 'number') {
      return;
    }
    if (snapshot.theme === themeIndex) {
      return;
    }
    setThemeIndex(snapshot.theme);
  }, [isReady, setThemeIndex, snapshot, themeIndex]);

  useEffect(() => {
    if (segments.length === 0) {
      return;
    }
    if (!isReady || !snapshot) {
      return;
    }
    const currentIdentity = `file_hash:${song.file_hash}`;
    if (snapshot.skip_intro_target !== currentIdentity) {
      return;
    }
    if (snapshot.skip_intro_signal > skipIntroSignalRef.current) {
      skipIntroSignalRef.current = snapshot.skip_intro_signal;
      handleSkipIntro();
    }
  }, [handleSkipIntro, isReady, segments.length, snapshot, song.file_hash]);

  useEffect(() => {
    if (segments.length === 0) {
      return;
    }
    if (!isReady || !snapshot) {
      return;
    }
    const currentIdentity = `file_hash:${song.file_hash}`;
    if (snapshot.skip_outro_target !== currentIdentity) {
      return;
    }
    if (snapshot.skip_outro_signal > skipOutroSignalRef.current) {
      skipOutroSignalRef.current = snapshot.skip_outro_signal;
      handleSkipOutro();
    }
  }, [handleSkipOutro, isReady, segments.length, snapshot, song.file_hash]);

  return (
    <div className="fixed inset-0 overflow-hidden bg-black" style={{ contain: 'strict' }}>
      <Background />

      {(isBooting || !isReady) && (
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
            {showExitHostButton && (
              <div className="mt-3">
                <button
                  type="button"
                  onClick={handleExitHost}
                  className="pointer-events-auto inline-flex min-h-[2rem] items-center justify-center rounded-sm border border-white/30 bg-black/40 px-3 py-1.5 text-xs text-white/90 transition-colors hover:bg-black/55 active:bg-black/70"
                >
                  Exit Host
                </button>
              </div>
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
          {showPitchGraph && (
            <PitchGraph series={series} position={hudPosition} scale={pitchGraphScale} />
          )}
          <LyricsDisplay
            segments={segments}
            verticalPosition={lyricsVerticalPosition}
            horizontalPosition={lyricsHorizontalPosition}
            scale={lyricsScale}
          />
        </>
      )}

      <PauseOverlay
        open={paused && !result.open}
        exitLabel={sessionPlayback ? 'Exit Playback' : 'Exit to Menu'}
        onContinue={handleContinue}
        onExit={showExitHostButton ? handleExitHost : handleExit}
      />

      <ResultDialog
        open={result.open}
        score={result.score}
        song={song}
        scores={result.scores}
        activeProfile={result.activeProfile}
        nextPending={result.nextPending}
        exitLabel={sessionPlayback ? 'Exit Playback' : 'Back to Menu'}
        onBack={result.onBack}
        onNext={result.onNext}
      />
    </div>
  );
}

export function PlaybackInner({
  song,
  config,
  queuePlayback,
  sessionPlayback,
}: PlaybackInnerProps) {
  return (
    <PlaybackProviders song={song} config={config}>
      <PlaybackLayout
        song={song}
        config={config}
        queuePlayback={queuePlayback}
        sessionPlayback={sessionPlayback}
      />
    </PlaybackProviders>
  );
}
