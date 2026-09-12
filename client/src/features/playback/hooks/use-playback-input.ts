import { useCallback, useEffect } from 'react';

import { useNavInput } from '@/features/menu/hooks/use-nav-input';
import { useGuideControls } from '@/features/playback/hooks/use-guide-controls';
import {
  usePlaybackMicActions,
  usePlaybackThemeActions,
  usePlaybackTranscriptActions,
  usePlaybackTranscriptState,
  usePlaybackTransportActions,
  usePlaybackTransportState,
} from '@/features/playback/providers';
import { useLatestRef } from '@/shared/hooks/use-latest-ref';
import type { AppConfig } from '@/types/AppConfig';

type KeyboardActions = {
  paused: boolean;
  toggleGuide: () => void;
  increaseGuide: () => void;
  decreaseGuide: () => void;
  handlePause: () => void;
  handleContinue: () => void;
  cycleTheme: () => void;
  cycleFlavor: () => void;
  handleToggleMic: () => void;
  handleCycleMic: () => void;
  handleToggleMicMonitor: () => void;
};

function handleGuideKey(key: string, actions: KeyboardActions): boolean {
  if (key === 'g' || key === 'G') {
    actions.toggleGuide();
    return true;
  }
  if (key === '=' || key === '+') {
    actions.increaseGuide();
    return true;
  }
  if (key === '-') {
    actions.decreaseGuide();
    return true;
  }
  return false;
}

function handleKeyboardShortcut(event: KeyboardEvent, actions: KeyboardActions): void {
  if (event.key === ' ') {
    event.preventDefault();
    if (actions.paused) {
      actions.handleContinue();
    } else {
      actions.handlePause();
    }
    return;
  }
  if (actions.paused || handleGuideKey(event.key, actions)) {
    return;
  }

  const shortcuts: Readonly<Record<string, () => void>> = {
    t: actions.cycleTheme,
    f: actions.cycleFlavor,
    m: actions.handleToggleMic,
    n: actions.handleCycleMic,
    r: actions.handleToggleMicMonitor,
  };
  shortcuts[event.key.toLowerCase()]?.();
}

/**
 * Wires keyboard + gamepad input for the playback session. Reads everything it
 * needs from the playback contexts; only the app config is passed in so we can
 * persist guide-volume changes without coupling this hook to the config query.
 */
export function usePlaybackInput(config: AppConfig | null) {
  const { paused, isReady } = usePlaybackTransportState();
  const { getCurrentTime, handlePause, handleContinue } = usePlaybackTransportActions();
  const { cycleTheme, cycleFlavor } = usePlaybackThemeActions();
  const { firstSegmentStart, lastSegmentEnd, introSkipLeadSec, hasSegments } =
    usePlaybackTranscriptState();
  const { handleSkipIntro, handleSkipOutro } = usePlaybackTranscriptActions();
  const { handleToggleMic, handleCycleMic, handleToggleMicMonitor } = usePlaybackMicActions();
  const { toggleGuide, increaseGuide, decreaseGuide } = useGuideControls(config);

  const pausedRef = useLatestRef(paused);

  // Gamepad: nav.back = pause/resume, nav.confirm = skip intro/outro
  useNavInput(
    useCallback(
      (action) => {
        if (action.back) {
          if (pausedRef.current) {
            handleContinue();
          } else {
            handlePause();
          }
          return;
        }

        if (pausedRef.current) {
          return;
        }

        if (action.confirm) {
          if (!isReady || !hasSegments) {
            return;
          }
          const t = getCurrentTime();
          if (t < firstSegmentStart - introSkipLeadSec) {
            handleSkipIntro();
          } else if (t > lastSegmentEnd + 1) {
            handleSkipOutro();
          }
        }
      },
      [
        handlePause,
        handleContinue,
        pausedRef,
        isReady,
        getCurrentTime,
        hasSegments,
        firstSegmentStart,
        lastSegmentEnd,
        introSkipLeadSec,
        handleSkipIntro,
        handleSkipOutro,
      ],
    ),
  );

  // Keyboard-only shortcuts (G, T, F, M, N, R, +/-, Space)
  useEffect(() => {
    const actions: KeyboardActions = {
      paused,
      toggleGuide,
      increaseGuide,
      decreaseGuide,
      handlePause,
      handleContinue,
      cycleTheme,
      cycleFlavor,
      handleToggleMic,
      handleCycleMic,
      handleToggleMicMonitor,
    };
    const onKeyDown = (event: KeyboardEvent) => handleKeyboardShortcut(event, actions);

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    paused,
    toggleGuide,
    increaseGuide,
    decreaseGuide,
    cycleTheme,
    cycleFlavor,
    handlePause,
    handleContinue,
    handleToggleMic,
    handleCycleMic,
    handleToggleMicMonitor,
  ]);
}
