/**
 * Web Audio–based playback for instrumental + guide vocals, with a shared
 * rAF tick that notifies subscribers for visuals (background sync, lyrics, HUD).
 * The returned API object is referentially stable across renders when its fields are unchanged.
 *
 * Graph: instrumental buffer → master gain → destination; vocals buffer → guide gain → master gain.
 * Playback position is derived from AudioContext.currentTime and a (offset, contextTimeAtStart)
 * pair because BufferSourceNode is one-shot: pause/seek recreate sources rather than mutating time.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { PlaybackAdapter } from '@/bridge/playback';
import { getAudioPathsClientMp3, playbackAdapter } from '@/bridge/playback';
import { t } from '@/i18n';

export type TimeSubscriber = (time: number) => void;

type InitialVolumes = {
  guide: number;
  master: number;
};

type DecodedAudioPair = {
  instrumental: AudioBuffer;
  /** `null` for LRC-provided songs without stems: only the original mix plays. */
  vocals: AudioBuffer | null;
  duration: number;
  decodeFormat: 'wav' | 'mp3';
};

const decodedAudioCache = new Map<string, DecodedAudioPair>();
const decodeInFlight = new Map<string, Promise<DecodedAudioPair>>();
const decodeErrorByHash = new Map<string, string>();
const DEFAULT_DECODE_CACHE_LIMIT = 3;
let decodeCacheLimit = DEFAULT_DECODE_CACHE_LIMIT;
let decodeSequentialChain: Promise<void> = Promise.resolve();

function runDecodeTask(
  decodeTask: () => Promise<DecodedAudioPair>,
  sequential: boolean,
): Promise<DecodedAudioPair> {
  if (!sequential) {
    return decodeTask();
  }

  const queued = decodeSequentialChain.catch(() => undefined).then(decodeTask);
  decodeSequentialChain = queued.then(
    () => undefined,
    () => undefined,
  );
  return queued;
}

function cacheDecodedAudio(fileHash: string, decoded: DecodedAudioPair): void {
  if (decodedAudioCache.has(fileHash)) {
    decodedAudioCache.delete(fileHash);
  }
  decodedAudioCache.set(fileHash, decoded);
  decodeErrorByHash.delete(fileHash);

  while (decodedAudioCache.size > decodeCacheLimit) {
    const oldest = decodedAudioCache.keys().next().value;
    if (!oldest) {
      break;
    }
    decodedAudioCache.delete(oldest);
  }
}

export function setPlaybackAudioCacheLimit(limit: number): void {
  const normalized = Number.isFinite(limit)
    ? Math.max(0, Math.floor(limit))
    : DEFAULT_DECODE_CACHE_LIMIT;
  decodeCacheLimit = normalized;
  while (decodedAudioCache.size > decodeCacheLimit) {
    const oldest = decodedAudioCache.keys().next().value;
    if (!oldest) {
      break;
    }
    decodedAudioCache.delete(oldest);
  }
}

export function clearPlaybackAudioCache(options?: { preserveHashes?: string[] }): void {
  const preserve = new Set((options?.preserveHashes ?? []).filter(Boolean));
  for (const hash of decodedAudioCache.keys()) {
    if (!preserve.has(hash)) {
      decodedAudioCache.delete(hash);
    }
  }
  for (const hash of decodeErrorByHash.keys()) {
    if (!preserve.has(hash)) {
      decodeErrorByHash.delete(hash);
    }
  }
}

async function decodeAudioForFileHash(
  fileHash: string,
  adapter: PlaybackAdapter,
  ctx: AudioContext,
  options?: { decodeTimeoutMs?: number; allowMp3Fallback?: boolean },
): Promise<DecodedAudioPair> {
  const decodeFromPaths = async (paths: { instrumental: string; vocals: string | null }) => {
    const decodeFormat: 'wav' | 'mp3' =
      paths.instrumental.toLowerCase().includes('.wav') &&
      (paths.vocals === null || paths.vocals.toLowerCase().includes('.wav'))
        ? 'wav'
        : 'mp3';
    const vocalsUrl = paths.vocals;
    const [instData, vocData] = await Promise.all([
      fetch(paths.instrumental).then((r) => {
        if (!r.ok) {
          throw new Error(`Failed to fetch instrumental: ${r.status}`);
        }
        return r.arrayBuffer();
      }),
      vocalsUrl === null
        ? Promise.resolve(null)
        : fetch(vocalsUrl).then((r) => {
            if (!r.ok) {
              throw new Error(`Failed to fetch vocals: ${r.status}`);
            }
            return r.arrayBuffer();
          }),
    ]);

    if (ctx.state === 'suspended') {
      // Don't block decode on resume; some browsers may delay until user gesture.
      void ctx.resume().catch(() => {
        // decodeAudioData can still run while suspended in modern browsers.
      });
    }

    const [instrumental, vocals] = await Promise.all([
      ctx.decodeAudioData(instData),
      vocData === null ? Promise.resolve(null) : ctx.decodeAudioData(vocData),
    ]);

    return {
      instrumental,
      vocals,
      duration: instrumental.duration,
      decodeFormat,
    };
  };

  const paths = await adapter.getAudioPaths(fileHash);
  const isWavSource =
    paths.instrumental.toLowerCase().includes('.wav') &&
    (paths.vocals === null || paths.vocals.toLowerCase().includes('.wav'));
  if (!options?.allowMp3Fallback || !isWavSource) {
    return decodeFromPaths(paths);
  }

  const timeoutMs = Math.max(1000, options.decodeTimeoutMs ?? 5500);
  let timeoutId: number | null = null;
  const timeout = new Promise<DecodedAudioPair>((_, reject) => {
    timeoutId = window.setTimeout(() => reject(new Error('decode-timeout')), timeoutMs);
  });

  try {
    return await Promise.race([decodeFromPaths(paths), timeout]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('decode-timeout')) {
      throw error;
    }
    const mp3Paths = await getAudioPathsClientMp3(fileHash);
    return decodeFromPaths(mp3Paths);
  } finally {
    if (timeoutId !== null) {
      window.clearTimeout(timeoutId);
    }
  }
}

function ensureDecodedAudio(
  fileHash: string,
  adapter: PlaybackAdapter,
  ctx: AudioContext,
  sequential = false,
  options?: { decodeTimeoutMs?: number; allowMp3Fallback?: boolean },
): Promise<DecodedAudioPair> {
  const cached = decodedAudioCache.get(fileHash);
  if (cached) {
    return Promise.resolve(cached);
  }

  const inflight = decodeInFlight.get(fileHash);
  if (inflight) {
    return inflight;
  }

  const task = runDecodeTask(
    () => decodeAudioForFileHash(fileHash, adapter, ctx, options),
    sequential,
  )
    .then((decoded) => {
      cacheDecodedAudio(fileHash, decoded);
      return decoded;
    })
    .finally(() => {
      decodeInFlight.delete(fileHash);
    });

  decodeInFlight.set(fileHash, task);
  return task;
}

/**
 * Host-side optimization: decode the next queued song ahead of time so
 * transition into playback avoids heavy decode stalls on low-power devices.
 */
export function prewarmPlaybackAudio(
  fileHash: string,
  adapter: PlaybackAdapter = playbackAdapter,
  options?: { sequential?: boolean },
): Promise<void> {
  if (!fileHash || decodedAudioCache.has(fileHash)) {
    return Promise.resolve();
  }
  const inflight = decodeInFlight.get(fileHash);
  if (inflight) {
    return inflight.then(() => undefined);
  }

  const task = runDecodeTask(async () => {
    const warmCtx = new AudioContext();
    try {
      const decoded = await decodeAudioForFileHash(fileHash, adapter, warmCtx);
      cacheDecodedAudio(fileHash, decoded);
      return decoded;
    } finally {
      void warmCtx.close().catch(() => {});
    }
  }, options?.sequential === true)
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      decodeErrorByHash.set(fileHash, message);
      throw error;
    })
    .finally(() => {
      decodeInFlight.delete(fileHash);
    });

  decodeInFlight.set(fileHash, task);
  return task.then(() => undefined);
}

export type PlaybackAudioCacheStatus = 'warm' | 'warming' | 'cold';

export function getPlaybackAudioCacheStatus(fileHash: string): PlaybackAudioCacheStatus {
  if (!fileHash) {
    return 'cold';
  }
  if (decodedAudioCache.has(fileHash)) {
    return 'warm';
  }
  if (decodeInFlight.has(fileHash)) {
    return 'warming';
  }
  return 'cold';
}

export function getPlaybackAudioCacheError(fileHash: string): string | null {
  if (!fileHash) {
    return null;
  }
  return decodeErrorByHash.get(fileHash) ?? null;
}

export type AudioPlayer = {
  getCurrentTime: () => number;
  subscribe: (fn: TimeSubscriber) => () => void;
  duration: number;
  isReady: boolean;
  isPlaying: boolean;
  isFinished: boolean;
  error: string | null;
  decodeFormat: 'wav' | 'mp3' | null;
  guideVolume: number;
  masterVolume: number;
  /** False for LRC-provided songs without stems: the original mix plays and
   * there is no separate guide vocal track to control. */
  guideAvailable: boolean;
  play: () => void;
  pause: () => void;
  resume: () => void;
  seek: (time: number) => void;
  setGuideVolume: (v: number) => void;
  setMasterVolume: (v: number) => void;
  cleanup: () => void;
  getVocalsBuffer: () => AudioBuffer | null;
  getScoringBuffer: () => AudioBuffer | null;
  getAudioContext: () => AudioContext | null;
};

export function useAudioPlayer(
  fileHash: string,
  initialVolumes: InitialVolumes,
  enabled: boolean,
  adapter: PlaybackAdapter = playbackAdapter,
  sequentialDecode = false,
  stickyPredecode = false,
  fastStartInstrumentalFirst = false,
): AudioPlayer {
  const { guide: initialGuideVolume, master: initialMasterVolume } = initialVolumes;
  const ctxRef = useRef<AudioContext | null>(null);
  const instrumentalBufRef = useRef<AudioBuffer | null>(null);
  const vocalsBufRef = useRef<AudioBuffer | null>(null);
  const instrumentalSrcRef = useRef<AudioBufferSourceNode | null>(null);
  const vocalsSrcRef = useRef<AudioBufferSourceNode | null>(null);
  const vocalsGainRef = useRef<GainNode | null>(null);
  const masterGainRef = useRef<GainNode | null>(null);
  const rafRef = useRef<number>(0);
  const currentTimeRef = useRef(0);
  const subscribersRef = useRef<Set<TimeSubscriber>>(new Set());
  /** Logical playback position (seconds) when the current sources were started. */
  const startOffsetRef = useRef(0);
  /** ctx.currentTime at the moment the current sources started (anchors wall-clock math). */
  const startContextTimeRef = useRef(0);
  const playingRef = useRef(false);
  /** Set on cleanup so async decode/start and onended ignore stale work after unmount. */
  const cancelledRef = useRef(false);

  const [duration, setDuration] = useState(0);
  const [isReady, setIsReady] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isFinished, setIsFinished] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [decodeFormat, setDecodeFormat] = useState<'wav' | 'mp3' | null>(null);
  const [guideVolume, setGuideVolumeState] = useState(initialGuideVolume);
  const [masterVolume, setMasterVolumeState] = useState(initialMasterVolume);
  const [guideAvailable, setGuideAvailable] = useState(true);

  useEffect(() => {
    // Keep only one decoded pair in performance mode unless sticky predecode is enabled.
    const targetLimit = sequentialDecode ? (stickyPredecode ? 2 : 1) : DEFAULT_DECODE_CACHE_LIMIT;
    setPlaybackAudioCacheLimit(targetLimit);
  }, [sequentialDecode, stickyPredecode]);

  const getVocalsBuffer = useCallback(() => vocalsBufRef.current, []);

  const getScoringBuffer = useCallback(
    () => vocalsBufRef.current ?? instrumentalBufRef.current,
    [],
  );

  const getAudioContext = useCallback(() => ctxRef.current, []);

  const getCurrentTime = useCallback(() => {
    const ctx = ctxRef.current;
    if (!ctx || !playingRef.current) {
      return currentTimeRef.current;
    }

    return startOffsetRef.current + (ctx.currentTime - startContextTimeRef.current);
  }, []);

  const subscribe = useCallback((fn: TimeSubscriber) => {
    subscribersRef.current.add(fn);

    return () => {
      subscribersRef.current.delete(fn);
    };
  }, []);

  const notifySubscribers = useCallback((currentTime: number) => {
    for (const fn of subscribersRef.current) {
      fn(currentTime);
    }
  }, []);

  const stopSources = useCallback(() => {
    playingRef.current = false;

    try {
      instrumentalSrcRef.current?.stop();
    } catch {
      /* BufferSourceNode throws if stopped twice */
    }
    try {
      vocalsSrcRef.current?.stop();
    } catch {
      /* BufferSourceNode throws if stopped twice */
    }

    instrumentalSrcRef.current = null;
    vocalsSrcRef.current = null;
  }, []);

  const startVocalsSourceAt = useCallback((offset: number) => {
    const ctx = ctxRef.current;
    const vocBuf = vocalsBufRef.current;
    const gainNode = vocalsGainRef.current;
    if (!ctx || !vocBuf || !gainNode) {
      return;
    }

    try {
      vocalsSrcRef.current?.stop();
    } catch {
      /* BufferSourceNode throws if stopped twice */
    }

    const clamped = Math.max(0, Math.min(offset, vocBuf.duration));
    const vocSrc = ctx.createBufferSource();
    vocSrc.buffer = vocBuf;
    vocSrc.connect(gainNode);
    vocSrc.start(0, clamped);
    vocalsSrcRef.current = vocSrc;
  }, []);

  const startSources = useCallback(
    (offset: number) => {
      const ctx = ctxRef.current;
      const instBuf = instrumentalBufRef.current;
      const vocBuf = vocalsBufRef.current;
      const gainNode = vocalsGainRef.current;
      const masterGainNode = masterGainRef.current;

      if (!ctx || !instBuf || !masterGainNode) {
        return;
      }

      stopSources();

      const clamped = Math.max(0, Math.min(offset, instBuf.duration));

      const instSrc = ctx.createBufferSource();
      instSrc.buffer = instBuf;
      instSrc.connect(masterGainNode);

      instSrc.addEventListener(
        'ended',
        () => {
          if (
            !cancelledRef.current &&
            playingRef.current &&
            instrumentalSrcRef.current === instSrc
          ) {
            playingRef.current = false;

            setIsFinished(true);
            setIsPlaying(false);
          }
        },
        { once: true },
      );

      startOffsetRef.current = clamped;
      startContextTimeRef.current = ctx.currentTime;

      instSrc.start(0, clamped);
      instrumentalSrcRef.current = instSrc;

      // No vocals stem (LRC-provided, no separation): play the original mix
      // through the instrumental node only.
      if (vocBuf && gainNode) {
        const vocSrc = ctx.createBufferSource();
        vocSrc.buffer = vocBuf;
        vocSrc.connect(gainNode);
        vocSrc.start(0, clamped);
        vocalsSrcRef.current = vocSrc;
      }

      playingRef.current = true;
    },
    [stopSources],
  );

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    let cancelled = false;

    cancelledRef.current = false;
    playingRef.current = false;

    startOffsetRef.current = 0;
    startContextTimeRef.current = 0;
    currentTimeRef.current = 0;
    setDecodeFormat(null);

    const ctx = new AudioContext();
    ctxRef.current = ctx;

    const masterGainNode = ctx.createGain();
    masterGainNode.gain.value = Math.max(0, Math.min(1, initialMasterVolume));
    masterGainNode.connect(ctx.destination);
    masterGainRef.current = masterGainNode;

    const gainNode = ctx.createGain();
    gainNode.gain.value = Math.max(0, Math.min(1, initialGuideVolume));
    gainNode.connect(masterGainNode);
    vocalsGainRef.current = gainNode;

    const isCancelled = () => cancelled || cancelledRef.current;
    const failLoad = (e: unknown) => {
      if (!isCancelled()) {
        setError(
          t('playback.audio.loadError', {
            error: e instanceof Error ? e.message : String(e),
          }),
        );
      }
    };

    if (fastStartInstrumentalFirst && sequentialDecode) {
      const cached = decodedAudioCache.get(fileHash);
      if (cached) {
        instrumentalBufRef.current = cached.instrumental;
        vocalsBufRef.current = cached.vocals;
        setDuration(cached.duration);
        setDecodeFormat(cached.decodeFormat);
        setGuideAvailable(cached.vocals !== null);
        setIsReady(true);
      } else if (decodeInFlight.has(fileHash)) {
        void decodeInFlight
          .get(fileHash)!
          .then((decoded) => {
            if (isCancelled()) {
              return;
            }
            instrumentalBufRef.current = decoded.instrumental;
            vocalsBufRef.current = decoded.vocals;
            setDuration(decoded.duration);
            setDecodeFormat(decoded.decodeFormat);
            setGuideAvailable(decoded.vocals !== null);
            setIsReady(true);
          })
          .catch(failLoad);
      } else {
        adapter
          .getAudioPaths(fileHash)
          .then(async (paths) => {
            if (isCancelled()) {
              return undefined;
            }

            const vocalsUrl = paths.vocals;
            const loadedDecodeFormat =
              paths.instrumental.toLowerCase().includes('.wav') &&
              (vocalsUrl === null || vocalsUrl.toLowerCase().includes('.wav'))
                ? 'wav'
                : 'mp3';
            setGuideAvailable(vocalsUrl !== null);

            const instData = await fetch(paths.instrumental).then((r) => {
              if (!r.ok) {
                throw new Error(`Failed to fetch instrumental: ${r.status}`);
              }
              return r.arrayBuffer();
            });
            const instrumental = await ctx.decodeAudioData(instData);
            if (isCancelled()) {
              return undefined;
            }

            instrumentalBufRef.current = instrumental;
            setDuration(instrumental.duration);
            setDecodeFormat(loadedDecodeFormat);
            setIsReady(true);

            // No vocals stem (LRC-provided, no separation): the original mix
            // already plays through the instrumental node.
            if (vocalsUrl === null) {
              return undefined;
            }

            let vocalsTimeoutId: number | null = null;
            const decodeVocalsWithTimeout = async (): Promise<AudioBuffer> => {
              const timeoutMs = 6500;
              const timeout = new Promise<AudioBuffer>((_, reject) => {
                vocalsTimeoutId = window.setTimeout(
                  () => reject(new Error('vocals-decode-timeout')),
                  timeoutMs,
                );
              });
              const primary = fetch(vocalsUrl)
                .then((r) => {
                  if (!r.ok) {
                    throw new Error(`Failed to fetch vocals: ${r.status}`);
                  }
                  return r.arrayBuffer();
                })
                .then((vocData) => ctx.decodeAudioData(vocData));
              return await Promise.race([primary, timeout]);
            };

            void Promise.resolve()
              .then(async () => {
                try {
                  return await decodeVocalsWithTimeout();
                } catch (error) {
                  const message = error instanceof Error ? error.message : String(error);
                  if (!message.includes('vocals-decode-timeout')) {
                    throw error;
                  }
                  const mp3Paths = await getAudioPathsClientMp3(fileHash);
                  if (mp3Paths.vocals === null) {
                    throw error;
                  }
                  const vocData = await fetch(mp3Paths.vocals).then((r) => {
                    if (!r.ok) {
                      throw new Error(`Failed to fetch fallback vocals: ${r.status}`, {
                        cause: error,
                      });
                    }
                    return r.arrayBuffer();
                  });
                  return await ctx.decodeAudioData(vocData);
                } finally {
                  if (vocalsTimeoutId !== null) {
                    window.clearTimeout(vocalsTimeoutId);
                  }
                }
              })
              .then((vocals) => {
                if (isCancelled()) {
                  return;
                }
                vocalsBufRef.current = vocals;
                if (playingRef.current) {
                  const currentOffset =
                    startOffsetRef.current + (ctx.currentTime - startContextTimeRef.current);
                  startVocalsSourceAt(currentOffset);
                }
              })
              .catch(() => {
                // Non-fatal in fast-start mode: keep instrumental playback alive.
              });
            return undefined;
          })
          .catch(failLoad);
      }
    } else {
      ensureDecodedAudio(fileHash, adapter, ctx, sequentialDecode, {
        decodeTimeoutMs: sequentialDecode ? 5000 : undefined,
        allowMp3Fallback: sequentialDecode,
      })
        .then(({ instrumental, vocals, duration, decodeFormat: loadedDecodeFormat }) => {
          if (isCancelled()) {
            return;
          }

          instrumentalBufRef.current = instrumental;
          vocalsBufRef.current = vocals;

          setDuration(duration);
          setDecodeFormat(loadedDecodeFormat);
          setGuideAvailable(vocals !== null);

          setIsReady(true);
        })
        .catch(failLoad);
    }

    let lastNotify = 0;
    const NOTIFY_INTERVAL = 33;

    const tick = () => {
      if (isCancelled()) {
        return;
      }

      if (playingRef.current && ctxRef.current) {
        const now = performance.now();
        const currentTime =
          startOffsetRef.current + (ctxRef.current.currentTime - startContextTimeRef.current);
        currentTimeRef.current = currentTime;

        if (now - lastNotify >= NOTIFY_INTERVAL) {
          lastNotify = now;
          for (const fn of subscribersRef.current) {
            fn(currentTime);
          }
        }
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafRef.current);
      stopSources();
      instrumentalBufRef.current = null;
      vocalsBufRef.current = null;
      vocalsGainRef.current = null;
      masterGainRef.current = null;
      void ctx.close();
      ctxRef.current = null;
    };
  }, [
    adapter,
    enabled,
    fileHash,
    fastStartInstrumentalFirst,
    initialGuideVolume,
    initialMasterVolume,
    sequentialDecode,
    startSources,
    startVocalsSourceAt,
    stopSources,
  ]);

  const play = useCallback(() => {
    if (playingRef.current) {
      return;
    }
    startSources(startOffsetRef.current);
    setIsPlaying(playingRef.current);
  }, [startSources]);

  const pause = useCallback(() => {
    const ctx = ctxRef.current;
    if (ctx && playingRef.current) {
      startOffsetRef.current += ctx.currentTime - startContextTimeRef.current;
    }

    stopSources();
    setIsPlaying(false);
  }, [stopSources]);

  const resume = useCallback(() => {
    startSources(startOffsetRef.current);
    setIsPlaying(true);
  }, [startSources]);

  const seek = useCallback(
    (time: number) => {
      const wasPlaying = playingRef.current;

      stopSources();

      startOffsetRef.current = time;
      currentTimeRef.current = time;

      if (wasPlaying) {
        startSources(time);
        setIsPlaying(true);
      }

      notifySubscribers(time);
      setIsFinished(false);
    },
    [stopSources, startSources, notifySubscribers],
  );

  const setGuideVolume = useCallback((v: number) => {
    const clamped = Math.max(0, Math.min(1, v));

    setGuideVolumeState(clamped);

    if (vocalsGainRef.current) {
      vocalsGainRef.current.gain.value = clamped;
    }
  }, []);

  const setMasterVolume = useCallback((v: number) => {
    const clamped = Math.max(0, Math.min(1, v));

    setMasterVolumeState(clamped);

    if (masterGainRef.current) {
      masterGainRef.current.gain.value = clamped;
    }
  }, []);

  const cleanup = useCallback(() => {
    cancelledRef.current = true;

    cancelAnimationFrame(rafRef.current);

    stopSources();

    void ctxRef.current?.close();
    ctxRef.current = null;
  }, [stopSources]);

  return useMemo(
    () => ({
      getCurrentTime,
      subscribe,
      duration,
      isReady,
      isPlaying,
      isFinished,
      error,
      decodeFormat,
      guideVolume,
      masterVolume,
      guideAvailable,
      play,
      pause,
      resume,
      seek,
      setGuideVolume,
      setMasterVolume,
      cleanup,
      getVocalsBuffer,
      getScoringBuffer,
      getAudioContext,
    }),
    [
      getCurrentTime,
      subscribe,
      duration,
      isReady,
      isPlaying,
      isFinished,
      error,
      decodeFormat,
      guideVolume,
      masterVolume,
      guideAvailable,
      play,
      pause,
      resume,
      seek,
      setGuideVolume,
      setMasterVolume,
      cleanup,
      getVocalsBuffer,
      getScoringBuffer,
      getAudioContext,
    ],
  );
}
