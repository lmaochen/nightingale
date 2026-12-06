import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

import { usePlaybackMicActions } from '@/features/playback/providers/playback-mic-context';
import { usePlaybackStartupActions } from '@/features/playback/providers/playback-startup-context';
import { usePlaybackThemeState } from '@/features/playback/providers/playback-theme-context';
import { usePlaybackTransportState } from '@/features/playback/providers/playback-transport-context';
import { t, useTranslation } from '@/i18n';

import { BackgroundLifecycleContext, useBackgroundLifecycle } from './background-lifecycle-context';
import { CustomBackground } from './custom-background';
import { PitchGuideBackground } from './pitch-guide-background';
import { PixabayVideo } from './pixabay-video';
import { ShaderVisualizer } from './shader-visualizer';
import { SourceVideo } from './source-video';
import { PITCH_GUIDE_SHADER_ID, themeKey } from './theme';

const LOAD_TIMEOUT_MS = 15_000;

type BackgroundOptions = {
  performanceMode?: boolean;
  movingBackgrounds?: boolean;
};

function ShaderBranch({
  id,
  shaderIndex,
  isPlaying,
  performanceMode = false,
}: {
  id: string;
  shaderIndex: number;
  isPlaying: boolean;
  performanceMode?: boolean;
}) {
  const { reactiveRef } = usePlaybackMicActions();
  const { ready } = useBackgroundLifecycle();
  if (id === PITCH_GUIDE_SHADER_ID) {
    return (
      <PitchGuideBackground
        shaderIndex={shaderIndex}
        isPlaying={isPlaying}
        reactiveRef={reactiveRef}
      />
    );
  }
  return (
    <ShaderVisualizer
      shaderIndex={shaderIndex}
      isPlaying={isPlaying}
      reactiveRef={performanceMode ? undefined : reactiveRef}
      performanceMode={performanceMode}
      onReady={ready}
    />
  );
}

function CustomBranch({ isPlaying }: { isPlaying: boolean }) {
  const { theme } = usePlaybackThemeState();
  const { reactiveRef } = usePlaybackMicActions();
  if (theme.kind !== 'custom') {
    return null;
  }
  return (
    <CustomBackground
      key={theme.background.id}
      background={theme.background}
      isPlaying={isPlaying}
      reactiveRef={reactiveRef}
    />
  );
}

function FallbackBackground({
  isPlaying,
  performanceMode = false,
}: {
  isPlaying: boolean;
  performanceMode?: boolean;
}) {
  const { reactiveRef } = usePlaybackMicActions();
  const { ready } = useBackgroundLifecycle();

  return (
    <ShaderVisualizer
      shaderIndex={0}
      isPlaying={isPlaying}
      reactiveRef={performanceMode ? undefined : reactiveRef}
      performanceMode={performanceMode}
      onReady={ready}
    />
  );
}

/** Static gradient used when moving backgrounds are disabled. */
function StaticBackground() {
  const { theme } = usePlaybackThemeState();
  const { markBackgroundReady } = usePlaybackStartupActions();
  const activeThemeKey = themeKey(theme);

  useEffect(() => {
    markBackgroundReady(activeThemeKey);
  }, [activeThemeKey, markBackgroundReady]);

  return <div className="fixed inset-0 bg-gradient-to-b from-slate-950 via-black to-slate-900" />;
}

function ActiveBackground({ performanceMode = false }: { performanceMode?: boolean }) {
  const { isPlaying } = usePlaybackTransportState();
  const { theme, videoFlavor, sourceVideoPath } = usePlaybackThemeState();
  const { markBackgroundReady } = usePlaybackStartupActions();
  const activeThemeKey = themeKey(theme);
  const readyRef = useRef(false);
  const failedRef = useRef(false);
  const [settled, setSettled] = useState(false);
  const [fallback, setFallback] = useState(false);

  const ready = useCallback(() => {
    if (readyRef.current || (failedRef.current && !fallback)) {
      return;
    }
    readyRef.current = true;
    setSettled(true);
    markBackgroundReady(activeThemeKey);
  }, [activeThemeKey, fallback, markBackgroundReady]);

  const failed = useCallback((message: string) => {
    if (failedRef.current || readyRef.current) {
      return;
    }
    failedRef.current = true;
    toast.error(t('playback.background.backgroundError', { value1: message }));
    setFallback(true);
  }, []);

  useEffect(() => {
    if (settled || fallback) {
      return undefined;
    }
    const timeout = window.setTimeout(
      () => failed(t('playback.background.timeout')),
      LOAD_TIMEOUT_MS,
    );
    return () => window.clearTimeout(timeout);
  }, [failed, fallback, settled]);

  const lifecycle = useMemo(() => ({ ready, failed }), [failed, ready]);

  return (
    <BackgroundLifecycleContext.Provider value={lifecycle}>
      <div className="fixed inset-0">
        {fallback ? (
          <FallbackBackground isPlaying={isPlaying} performanceMode={performanceMode} />
        ) : (
          <>
            {typeof sourceVideoPath === 'string' && sourceVideoPath !== '' && (
              <SourceVideo isActive={theme.kind === 'source'} />
            )}
            {theme.kind === 'shader' && (
              <ShaderBranch
                id={theme.id}
                shaderIndex={theme.shaderIndex}
                isPlaying={isPlaying}
                performanceMode={performanceMode}
              />
            )}
            {theme.kind === 'pixabay' && (
              <PixabayVideo flavor={videoFlavor} isPlaying={isPlaying} />
            )}
            {theme.kind === 'custom' && <CustomBranch isPlaying={isPlaying} />}
          </>
        )}
      </div>
    </BackgroundLifecycleContext.Provider>
  );
}

function BackgroundImpl({ performanceMode = false, movingBackgrounds = true }: BackgroundOptions) {
  useTranslation();
  const { theme } = usePlaybackThemeState();
  if (!movingBackgrounds) {
    return <StaticBackground />;
  }
  return <ActiveBackground key={themeKey(theme)} performanceMode={performanceMode} />;
}

export const Background = memo(BackgroundImpl);
