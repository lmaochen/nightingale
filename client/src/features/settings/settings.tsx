import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';

import { setFullScreen, isFullScreen as tauriIsFullScreen } from '@/bridge/fullScreen';
import { openUrl } from '@/bridge/opener';
import { getPlaybackWarmupStatus, warmServerPcmCache, warmStemsCache } from '@/bridge/playback';
import { getPreloadedSongsMeta, loadSongsMeta } from '@/bridge/songs';
import { clampPlaybackScale, DEFAULT_PLAYBACK_SCALE } from '@/features/playback/lib/display-scale';
import { BackgroundSettings } from '@/features/settings/components/background-settings';
import {
  ALIGN_BACKENDS,
  ASR_ENGINES,
  AUTO_RESCAN_SECONDS_MAX,
  AUTO_RESCAN_SECONDS_MIN,
  AUTO_RESCAN_SECONDS_STEP,
  DEFAULT_GUEST_LIST_LIMIT,
  DEFAULT_KARAOKE_ALLOW_GUEST_CONTROLS,
  DEFAULT_KARAOKE_DISPLAY_NAME,
  DEFAULT_KARAOKE_ENABLED,
  DEFAULT_KARAOKE_PIN,
  DEFAULT_SONG_REQUEST_VIDEOS,
  GUEST_LIST_LIMIT_OPTIONS,
  DEFAULTS,
  LYRICS_HORIZONTAL_POSITIONS,
  LYRICS_ROMANIZATION_MODES,
  LYRICS_VERTICAL_POSITIONS,
  MODELS,
  NAV,
  PLAYBACK_MODES,
  PLAYBACK_SCALE_MAX,
  PLAYBACK_SCALE_MIN,
  PLAYBACK_SCALE_STEP,
  SEPARATORS,
  SETTINGS_TABS,
  VOCAL_THRESHOLD_MAX,
  getAnalysisNav,
  type SettingsTab,
} from '@/features/settings/components/constants';
import { LogViewer } from '@/features/settings/components/log-viewer';
import { MicrophoneSettings } from '@/features/settings/components/microphone-settings';
import { PlaybackPreview } from '@/features/settings/components/playback-preview';
import {
  Hint,
  NumberButtonGroup,
  PageHeader,
  SettingsButtonGroup,
  SettingsSelect,
} from '@/features/settings/components/settings-controls';
import { useSettingsNavigation } from '@/features/settings/hooks/use-settings-navigation';
import { formatNumber, LANGUAGE_OPTIONS, t, useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import { ButtonGroup } from '@/shared/components/ui/button-group';
import { Field, FieldGroup } from '@/shared/components/ui/field';
import { Input } from '@/shared/components/ui/input';
import { Label } from '@/shared/components/ui/label';
import { Slider } from '@/shared/components/ui/slider';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/shared/components/ui/tabs';
import { useConfig } from '@/shared/config/use-config';
import { useConfigMutation } from '@/shared/config/use-config-mutation';
import { cn } from '@/shared/utils/cn';
import type { AppConfig } from '@/types/AppConfig';
import type { GuestListLimit } from '@/types/GuestListLimit';

// WAV sizes used to estimate the extra disk the server PCM cache would need.
const WAV_STEREO_44K16_BYTES_PER_MINUTE_PER_STEM = 44_100 * 2 * 2 * 60;
const WAV_MONO_22K16_BYTES_PER_MINUTE_PER_STEM = 22_050 * 2 * 1 * 60;
const ESTIMATED_AVG_SONG_SECONDS = 240;

function formatBytesEstimate(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const fixed = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(fixed)} ${units[idx]}`;
}

function formatWarmupProgress(
  status:
    | {
        running: boolean;
        total: number;
        processed: number;
        warmed: number;
        failed: number;
        skipped: number;
      }
    | undefined,
): string {
  if (!status) {
    return 'Status unavailable';
  }
  const total = Math.max(0, status.total);
  const processed = Math.max(0, Math.min(status.processed, total || status.processed));
  const done = total > 0 && !status.running && processed >= total;
  const prefix = status.running ? 'Running' : done ? 'Complete' : 'Idle';
  return `${prefix}: ${processed}/${total || '?'} | warm ${status.warmed} | failed ${status.failed} | skipped ${status.skipped}`;
}
const TRANSLATIONS_URL =
  'https://github.com/rzru/nightingale/tree/master/client/src/i18n/translations#readme';

const generalSettings = (config: AppConfig | undefined) => {
  if (!config) {
    return {
      fullscreen: undefined,
      preferredMic: null,
      combineMultiChannel: true,
      micMonitorGain: DEFAULTS.mic_monitor_gain,
      micLatency: DEFAULTS.mic_latency_compensation_sec,
    };
  }

  return {
    fullscreen: config.fullscreen,
    preferredMic: config.preferred_mic,
    combineMultiChannel: config.combine_multi_channel ?? true,
    micMonitorGain: config.mic_monitor_gain ?? DEFAULTS.mic_monitor_gain,
    micLatency: config.mic_latency_compensation_sec ?? DEFAULTS.mic_latency_compensation_sec,
  };
};

const playbackSettings = (config: AppConfig | undefined) => {
  const performanceMode = config?.playback_performance_mode ?? DEFAULTS.playback_performance_mode;
  if (!config) {
    return {
      mode: DEFAULTS.playback_mode,
      masterVolume: DEFAULTS.master_volume,
      lyricsVertical: DEFAULTS.lyrics_vertical_position,
      lyricsHorizontal: DEFAULTS.lyrics_horizontal_position,
      lyricsScale: DEFAULT_PLAYBACK_SCALE,
      pitchGraphScale: DEFAULT_PLAYBACK_SCALE,
      lyricsRomanizationMode: DEFAULTS.lyrics_romanization_mode,
      performanceMode,
      showPitchGraph: DEFAULTS.playback_show_pitch_graph,
      movingBackgrounds: !performanceMode,
      audioDecodeMode: 'client_mp3',
      warmupCacheEnabled: DEFAULTS.playback_warmup_cache_enabled,
      stickyPredecode: DEFAULTS.playback_sticky_predecode,
      fastStart: DEFAULTS.playback_fast_start_instrumental_first,
    };
  }

  return {
    mode: config.playback_mode ?? DEFAULTS.playback_mode,
    masterVolume: config.master_volume ?? DEFAULTS.master_volume,
    lyricsVertical: config.lyrics_vertical_position ?? DEFAULTS.lyrics_vertical_position,
    lyricsHorizontal: config.lyrics_horizontal_position ?? DEFAULTS.lyrics_horizontal_position,
    lyricsScale: clampPlaybackScale(config.lyrics_scale),
    pitchGraphScale: clampPlaybackScale(config.pitch_graph_scale),
    lyricsRomanizationMode: config.lyrics_romanization_mode ?? DEFAULTS.lyrics_romanization_mode,
    performanceMode,
    showPitchGraph: config?.playback_show_pitch_graph ?? DEFAULTS.playback_show_pitch_graph,
    movingBackgrounds: config?.playback_moving_backgrounds ?? !performanceMode,
    audioDecodeMode:
      config?.playback_audio_decode_mode === 'server_pcm' ? 'server_pcm' : 'client_mp3',
    warmupCacheEnabled:
      config?.playback_warmup_cache_enabled ?? DEFAULTS.playback_warmup_cache_enabled,
    stickyPredecode: config?.playback_sticky_predecode ?? DEFAULTS.playback_sticky_predecode,
    fastStart:
      config?.playback_fast_start_instrumental_first ??
      DEFAULTS.playback_fast_start_instrumental_first,
  };
};

const librarySettings = (config: AppConfig | undefined) => ({
  autoRescanSeconds: config?.auto_rescan_seconds ?? DEFAULTS.auto_rescan_seconds,
  autoAnalyzeNewContent: config?.auto_analyze_new_content ?? DEFAULTS.auto_analyze_new_content,
  requestVideos: config?.song_request_videos ?? DEFAULT_SONG_REQUEST_VIDEOS,
});

const guestListLimitKey = (limit: GuestListLimit): string =>
  limit.mode === 'capped' ? `capped-${limit.tracks}` : limit.mode;

const guestListLimitLabel = (limit: GuestListLimit): string => {
  switch (limit.mode) {
    case 'songs_only':
      return t('settings.songRequests.songsOnly');
    case 'capped':
      return formatNumber(limit.tracks);
    case 'unlimited':
      return t('settings.songRequests.noLimit');
  }
};

const karaokeSettings = (config: AppConfig | undefined) => ({
  enabled: config?.karaoke_enabled ?? DEFAULT_KARAOKE_ENABLED,
  pin: config?.karaoke_pin ?? DEFAULT_KARAOKE_PIN,
  displayName: config?.karaoke_display_name ?? DEFAULT_KARAOKE_DISPLAY_NAME,
  allowGuestControls: config?.karaoke_allow_guest_controls ?? DEFAULT_KARAOKE_ALLOW_GUEST_CONTROLS,
  guestListLimit: config?.song_request_guest_list_limit ?? DEFAULT_GUEST_LIST_LIMIT,
});

const pendingValue = <T,>(input: T | null, saved: T): T => input ?? saved;

const analysisSettings = (config: AppConfig | undefined) => {
  if (!config) {
    return {
      asrEngine: DEFAULTS.asr_engine,
      separator: DEFAULTS.separator,
      whisperModel: DEFAULTS.whisper_model,
      beamSize: DEFAULTS.beam_size,
      alignBackend: DEFAULTS.align_backend,
      autoAnalyze: DEFAULTS.auto_analyze,
      batchSize: DEFAULTS.batch_size,
      vocalThreshold: DEFAULTS.vocal_detection_threshold_pct,
    };
  }

  return {
    asrEngine: config.asr_engine ?? DEFAULTS.asr_engine,
    separator: config.separator ?? DEFAULTS.separator,
    whisperModel: config.whisper_model ?? DEFAULTS.whisper_model,
    beamSize: config.beam_size ?? DEFAULTS.beam_size,
    alignBackend: config.align_backend ?? DEFAULTS.align_backend,
    autoAnalyze: config.auto_analyze === true,
    batchSize: config.batch_size ?? DEFAULTS.batch_size,
    vocalThreshold: config.vocal_detection_threshold_pct ?? DEFAULTS.vocal_detection_threshold_pct,
  };
};

const isSettingsTab = (value: string): value is SettingsTab =>
  SETTINGS_TABS.some((tab) => tab.value === value);

export const SettingsPage = () => {
  const navigate = useNavigate();
  const { data: config } = useConfig();
  const { mutate } = useConfigMutation();
  const { preference, setLanguage } = useTranslation();

  const containerRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<SettingsTab>('general');
  const [backgroundDialogOpen, setBackgroundDialogOpen] = useState(false);
  const [hasMultiChannelInput, setHasMultiChannelInput] = useState(false);
  const general = generalSettings(config);
  const playback = playbackSettings(config);
  const analysis = analysisSettings(config);
  const library = librarySettings(config);
  const karaoke = karaokeSettings(config);
  const [isFullScreen, setIsFullScreen] = useState<boolean | null | undefined>(general.fullscreen);
  const [micMonitorGainInput, setMicMonitorGain] = useState<number | null>(null);
  const micMonitorGain = micMonitorGainInput ?? general.micMonitorGain;
  const [micLatencySecInput, setMicLatencySec] = useState<number | null>(null);
  const micLatencySec = micLatencySecInput ?? general.micLatency;
  const [masterVolumeInput, setMasterVolume] = useState<number | null>(null);
  const masterVolume = masterVolumeInput ?? playback.masterVolume;
  const [lyricsVerticalInput, setLyricsVertical] = useState<string | null>(null);
  const lyricsVertical = pendingValue(lyricsVerticalInput, playback.lyricsVertical);
  const [lyricsHorizontalInput, setLyricsHorizontal] = useState<string | null>(null);
  const lyricsHorizontal = pendingValue(lyricsHorizontalInput, playback.lyricsHorizontal);
  const [lyricsScaleInput, setLyricsScale] = useState<number | null>(null);
  const lyricsScale = pendingValue(lyricsScaleInput, playback.lyricsScale);
  const [pitchGraphScaleInput, setPitchGraphScale] = useState<number | null>(null);
  const pitchGraphScale = pendingValue(pitchGraphScaleInput, playback.pitchGraphScale);
  const [lyricsRomanizationModeInput, setLyricsRomanizationMode] = useState<string | null>(null);
  const lyricsRomanizationMode = pendingValue(
    lyricsRomanizationModeInput,
    playback.lyricsRomanizationMode,
  );
  const [vocalThresholdPctInput, setVocalThresholdPct] = useState<number | null>(null);
  const vocalThresholdPct = vocalThresholdPctInput ?? analysis.vocalThreshold;
  const [autoRescanSecondsInput, setAutoRescanSeconds] = useState<number | null>(null);
  const autoRescanSeconds = autoRescanSecondsInput ?? library.autoRescanSeconds;
  const [karaokePinDraft, setKaraokePinDraft] = useState<string | null>(null);
  const karaokePinValue = karaokePinDraft ?? karaoke.pin;
  const [karaokeDisplayNameDraft, setKaraokeDisplayNameDraft] = useState<string | null>(null);
  const karaokeDisplayNameValue = karaokeDisplayNameDraft ?? karaoke.displayName;

  const close = (): void => {
    void navigate('/');
  };
  const asrEngine = analysis.asrEngine;
  const isParakeet = asrEngine === 'parakeet';
  const analysisNav = getAnalysisNav(isParakeet);

  const modelOptions = useMemo(() => MODELS.map((model) => ({ value: model, label: model })), []);
  const masterVolumePct = Math.round(masterVolume * 100);
  const lyricsScalePct = Math.round(lyricsScale * 100);
  const pitchGraphScalePct = Math.round(pitchGraphScale * 100);
  const vocalThresholdDisplayPct = Math.round(vocalThresholdPct * 100);
  const batchSize = analysis.batchSize;
  const beamSize = analysis.beamSize;
  const playbackPerformanceMode = playback.performanceMode;
  const playbackShowPitchGraph = playback.showPitchGraph;
  const playbackMovingBackgrounds = playback.movingBackgrounds;
  const playbackAudioDecodeMode = playback.audioDecodeMode;
  const playbackWarmupCacheEnabled = playback.warmupCacheEnabled;
  const playbackStickyPredecode = playback.stickyPredecode;
  const playbackFastStartInstrumentalFirst = playback.fastStart;
  const autoAnalyzeNewContent = library.autoAnalyzeNewContent;
  const karaokeEnabled = karaoke.enabled;
  const karaokeAllowGuestControls = karaoke.allowGuestControls;

  const { data: warmupStatus } = useQuery({
    queryKey: ['playback-warmup-status'],
    queryFn: getPlaybackWarmupStatus,
    enabled: tab === 'playback',
    refetchInterval: (data) => {
      if (!data) {
        return 3000;
      }
      return data.stems.running || data.server_pcm.running ? 1000 : 3000;
    },
  });

  const preloadedSongsMeta = getPreloadedSongsMeta();
  const { data: pcmEstimateMeta } = useQuery({
    queryKey: ['settings-server-pcm-estimate-meta'],
    queryFn: loadSongsMeta,
    enabled: tab === 'playback',
    staleTime: 60_000,
    ...(preloadedSongsMeta !== undefined ? { initialData: preloadedSongsMeta } : {}),
  });

  const estimatedSongCount = pcmEstimateMeta?.processed_count ?? 0;
  const pcmBytesPerMinutePerStem = playbackPerformanceMode
    ? WAV_MONO_22K16_BYTES_PER_MINUTE_PER_STEM
    : WAV_STEREO_44K16_BYTES_PER_MINUTE_PER_STEM;
  const estimatedPcmSizeLabel = formatBytesEstimate(
    ((estimatedSongCount * ESTIMATED_AVG_SONG_SECONDS) / 60) * pcmBytesPerMinutePerStem * 2,
  );

  useEffect(() => {
    const updateIsFullScreen = async () => {
      setIsFullScreen(await tauriIsFullScreen());
    };

    void updateIsFullScreen();
  }, []);

  const updateMicMonitorGain = (gain: number) => {
    setMicMonitorGain(gain);
    mutate({ mic_monitor_gain: gain });
  };

  const updateMicLatency = (latencySec: number) => {
    setMicLatencySec(latencySec);
    mutate({ mic_latency_compensation_sec: latencySec });
  };

  const updateMasterVolume = (volume: number) => {
    setMasterVolume(volume);
    mutate({ master_volume: volume });
  };

  const updateLanguage = (language: string) => {
    setLanguage(language);
    mutate({ language: language === 'system' ? null : language });
  };

  const updateLyricsScale = (scale: number) => {
    setLyricsScale(scale);
    mutate({ lyrics_scale: scale });
  };

  const updatePitchGraphScale = (scale: number) => {
    setPitchGraphScale(scale);
    mutate({ pitch_graph_scale: scale });
  };

  const updateVocalThreshold = (pct: number) => {
    setVocalThresholdPct(pct);
    mutate({ vocal_detection_threshold_pct: pct });
  };

  const updateAutoRescanSeconds = (seconds: number) => {
    setAutoRescanSeconds(seconds);
    mutate({ auto_rescan_seconds: seconds });
  };

  const commitKaraokePin = () => {
    const trimmed = karaokePinValue.trim();
    mutate({ karaoke_pin: trimmed.length > 0 ? trimmed : null });
  };

  const commitKaraokeDisplayName = () => {
    const trimmed = karaokeDisplayNameValue.trim();
    mutate({ karaoke_display_name: trimmed.length > 0 ? trimmed : null });
  };

  const startStemWarmup = async () => {
    try {
      const started = await warmStemsCache();
      if (started) {
        toast.success('Stem cache warmup started in background.');
      } else {
        toast.message('Stem cache warmup is already running.');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(`Failed to start stem warmup: ${message}`);
    }
  };

  const startServerPcmWarmup = async () => {
    try {
      const started = await warmServerPcmCache();
      if (started) {
        toast.success('Server PCM warmup started in background.');
      } else {
        toast.message('Server PCM warmup is already running.');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(`Failed to start server PCM warmup: ${message}`);
    }
  };

  const toggleWindowMode = (fullscreen: boolean) => {
    setIsFullScreen(fullscreen);
    void setFullScreen(fullscreen);
    mutate({ fullscreen });
  };

  const resetDefaults = () => {
    mutate(DEFAULTS);
    setMicMonitorGain(DEFAULTS.mic_monitor_gain);
    setMicLatencySec(DEFAULTS.mic_latency_compensation_sec);
    setMasterVolume(DEFAULTS.master_volume);
    setLyricsVertical(DEFAULTS.lyrics_vertical_position);
    setLyricsHorizontal(DEFAULTS.lyrics_horizontal_position);
    setLyricsScale(DEFAULTS.lyrics_scale);
    setPitchGraphScale(DEFAULTS.pitch_graph_scale);
    setLyricsRomanizationMode(DEFAULTS.lyrics_romanization_mode);
    setVocalThresholdPct(DEFAULTS.vocal_detection_threshold_pct);
    setAutoRescanSeconds(DEFAULTS.auto_rescan_seconds);
    setKaraokePinDraft(DEFAULT_KARAOKE_PIN);
    setKaraokeDisplayNameDraft(DEFAULT_KARAOKE_DISPLAY_NAME);
  };

  const { footerSegment, getFocusClassName, syncFocusFromElement } = useSettingsNavigation({
    containerRef,
    enabled: !backgroundDialogOpen,
    tab,
    isParakeet,
    hasMultiChannelInput,
    micMonitorGain,
    micLatencySec,
    masterVolume,
    lyricsScale,
    pitchGraphScale,
    vocalThresholdPct,
    autoRescanSeconds,
    onBack: close,
    onTabChange: setTab,
    onMicMonitorGainChange: updateMicMonitorGain,
    onMicLatencyChange: updateMicLatency,
    onMasterVolumeChange: updateMasterVolume,
    onLyricsScaleChange: updateLyricsScale,
    onPitchGraphScaleChange: updatePitchGraphScale,
    onVocalThresholdChange: updateVocalThreshold,
    onAutoRescanSecondsChange: updateAutoRescanSeconds,
  });

  return (
    <div
      ref={containerRef}
      className="h-full overflow-y-auto px-4 pb-5 pt-14 sm:px-6 md:pt-5 lg:px-8"
      onMouseMoveCapture={(event) => syncFocusFromElement(event.target)}
      onFocusCapture={(event) => syncFocusFromElement(event.target)}
    >
      <div className="mx-auto flex max-w-4xl flex-col gap-5">
        <PageHeader />

        <Tabs
          value={tab}
          onValueChange={(value) => {
            if (isSettingsTab(value)) {
              setTab(value);
            }
          }}
        >
          <TabsList className="scrollbar-hide max-w-full overflow-x-auto overflow-y-hidden sm:w-fit">
            {SETTINGS_TABS.map((settingsTab, slot) => (
              <TabsTrigger
                key={settingsTab.value}
                value={settingsTab.value}
                className={getFocusClassName(NAV.tabSegment, slot)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    setTab(settingsTab.value);
                  }
                }}
              >
                {t(settingsTab.label)}
              </TabsTrigger>
            ))}
          </TabsList>

          <TabsContent value="general" className="mt-4">
            <FieldGroup>
              <Field>
                <Label>{t('settings.window')}</Label>
                <ButtonGroup>
                  <Button
                    variant={isFullScreen === true ? 'outline' : 'default'}
                    onClick={() => toggleWindowMode(false)}
                    className={getFocusClassName(NAV.general.window, 0)}
                  >
                    {t('settings.windowed')}
                  </Button>
                  <Button
                    variant={isFullScreen === false ? 'outline' : 'default'}
                    onClick={() => toggleWindowMode(true)}
                    className={getFocusClassName(NAV.general.window, 1)}
                  >
                    {t('settings.fullscreen')}
                  </Button>
                </ButtonGroup>
              </Field>

              <Field>
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="interface-language">
                    {t('settings.language.interfaceLabel')}
                  </Label>
                  <Button
                    variant="link"
                    className={cn(
                      'h-auto px-0 leading-none',
                      getFocusClassName(NAV.general.language, 1),
                    )}
                    onClick={() => void openUrl(TRANSLATIONS_URL)}
                  >
                    {t('settings.language.contribute')}
                  </Button>
                </div>
                <Hint>{t('settings.language.description')}</Hint>
                <SettingsSelect
                  id="interface-language"
                  label={t('settings.language.label')}
                  placeholder={t('settings.language.placeholder')}
                  value={preference}
                  options={LANGUAGE_OPTIONS}
                  triggerClassName={getFocusClassName(NAV.general.language, 0)}
                  onValueChange={updateLanguage}
                />
              </Field>

              <MicrophoneSettings
                savedMicId={general.preferredMic}
                combineMultiChannel={general.combineMultiChannel}
                monitorGain={micMonitorGain}
                latencySec={micLatencySec}
                getFocusClassName={getFocusClassName}
                onMultiChannelAvailabilityChange={setHasMultiChannelInput}
                onMonitorGainChange={updateMicMonitorGain}
                onLatencyChange={updateMicLatency}
              />
            </FieldGroup>
          </TabsContent>

          <TabsContent value="playback" className="mt-4">
            <div className="space-y-5">
              <div className="w-[65%]">
                <PlaybackPreview
                  lyricsVerticalPosition={lyricsVertical}
                  lyricsHorizontalPosition={lyricsHorizontal}
                  lyricsScale={lyricsScale}
                  pitchGraphScale={pitchGraphScale}
                />
              </div>

              <FieldGroup>
                <BackgroundSettings
                  selectClassName={getFocusClassName(NAV.playback.background, 0)}
                  manageClassName={getFocusClassName(NAV.playback.background, 1)}
                  onDialogOpenChange={setBackgroundDialogOpen}
                />

                <Field>
                  <Label htmlFor="playback-mode-1">{t('settings.playbackMode')}</Label>
                  <Hint>{t('settings.chooseWhetherPlaybackReplacesTheDescription')}</Hint>
                  <SettingsSelect
                    id="settings.playbackMode1"
                    label={t('settings.playbackMode')}
                    placeholder={t('settings.selectPlaybackMode')}
                    value={playback.mode}
                    options={PLAYBACK_MODES}
                    triggerClassName={getFocusClassName(NAV.playback.mode)}
                    onValueChange={(playback_mode) => mutate({ playback_mode })}
                  />
                </Field>

                <Field>
                  <Label>{t('settings.masterVolume')}</Label>
                  <Hint>
                    {t('settings.overallPlaybackVolumeValue1', { value1: masterVolumePct })}
                  </Hint>
                  <Slider
                    min={0}
                    max={100}
                    step={1}
                    value={[masterVolumePct]}
                    onValueChange={([pct]) => updateMasterVolume(pct / 100)}
                    className={getFocusClassName(NAV.playback.masterVolume)}
                  />
                </Field>

                <Field>
                  <Label htmlFor="lyrics-vertical-position-1">
                    {t('settings.lyricsVerticalPosition')}
                  </Label>
                  <Hint>{t('settings.topMovesPlaybackHudAndDescription')}</Hint>
                  <SettingsSelect
                    id="settings.lyricsVerticalPosition1"
                    label={t('settings.lyricsVerticalPosition')}
                    placeholder={t('settings.selectVerticalPosition')}
                    value={lyricsVertical}
                    options={LYRICS_VERTICAL_POSITIONS}
                    triggerClassName={getFocusClassName(NAV.playback.lyricsVerticalPosition)}
                    onValueChange={(lyrics_vertical_position) => {
                      setLyricsVertical(lyrics_vertical_position);
                      mutate({ lyrics_vertical_position });
                    }}
                  />
                </Field>

                <Field>
                  <Label htmlFor="lyrics-horizontal-position-1">
                    {t('settings.lyricsHorizontalPosition')}
                  </Label>
                  <Hint>{t('settings.alignLyricsLeftCenterOrDescription')}</Hint>
                  <SettingsSelect
                    id="settings.lyricsHorizontalPosition1"
                    label={t('settings.lyricsHorizontalPosition')}
                    placeholder={t('settings.selectHorizontalPosition')}
                    value={lyricsHorizontal}
                    options={LYRICS_HORIZONTAL_POSITIONS}
                    triggerClassName={getFocusClassName(NAV.playback.lyricsHorizontalPosition)}
                    onValueChange={(lyrics_horizontal_position) => {
                      setLyricsHorizontal(lyrics_horizontal_position);
                      mutate({ lyrics_horizontal_position });
                    }}
                  />
                </Field>

                <Field>
                  <Label>{t('settings.lyricsScale')}</Label>
                  <Hint>
                    {t('settings.sizeOfLyricsDuringPlaybackValue1', { value1: lyricsScalePct })}
                  </Hint>
                  <Slider
                    min={PLAYBACK_SCALE_MIN * 100}
                    max={PLAYBACK_SCALE_MAX * 100}
                    step={PLAYBACK_SCALE_STEP * 100}
                    value={[lyricsScalePct]}
                    onValueChange={([pct]) => updateLyricsScale(pct / 100)}
                    className={getFocusClassName(NAV.playback.lyricsScale)}
                  />
                </Field>

                <Field>
                  <Label>{t('settings.pitchGraphScale')}</Label>
                  <Hint>
                    {t('settings.sizeOfPitchGraphDuringPlaybackValue1', {
                      value1: pitchGraphScalePct,
                    })}
                  </Hint>
                  <Slider
                    min={PLAYBACK_SCALE_MIN * 100}
                    max={PLAYBACK_SCALE_MAX * 100}
                    step={PLAYBACK_SCALE_STEP * 100}
                    value={[pitchGraphScalePct]}
                    onValueChange={([pct]) => updatePitchGraphScale(pct / 100)}
                    className={getFocusClassName(NAV.playback.pitchGraphScale)}
                  />
                </Field>

                <Field>
                  <Label>{t('settings.romanizeLyrics')}</Label>
                  <Hint>{t('settings.whetherToShowRomanizedLyricsDescription')}</Hint>
                  <SettingsButtonGroup
                    value={lyricsRomanizationMode}
                    options={LYRICS_ROMANIZATION_MODES}
                    segment={NAV.playback.lyricsRomanizationMode}
                    getFocusClassName={getFocusClassName}
                    onChange={(lyrics_romanization_mode) => {
                      setLyricsRomanizationMode(lyrics_romanization_mode);
                      mutate({ lyrics_romanization_mode });
                    }}
                  />
                </Field>

                <Field>
                  <Label>Performance mode</Label>
                  <Hint>
                    Reduces animation/render workload for low-power tablets and older devices
                  </Hint>
                  <ButtonGroup>
                    <Button
                      variant={playbackPerformanceMode ? 'outline' : 'default'}
                      onClick={() => mutate({ playback_performance_mode: false })}
                      className={getFocusClassName(NAV.playback.performanceMode, 0)}
                    >
                      Off
                    </Button>
                    <Button
                      variant={playbackPerformanceMode ? 'default' : 'outline'}
                      onClick={() => mutate({ playback_performance_mode: true })}
                      className={getFocusClassName(NAV.playback.performanceMode, 1)}
                    >
                      On
                    </Button>
                  </ButtonGroup>
                </Field>

                <Field>
                  <Label>Pitch graph overlay</Label>
                  <Hint>Show/hide the pitch graph independently from performance mode</Hint>
                  <ButtonGroup>
                    <Button
                      variant={playbackShowPitchGraph ? 'default' : 'outline'}
                      onClick={() => mutate({ playback_show_pitch_graph: true })}
                      className={getFocusClassName(NAV.playback.pitchGraph, 0)}
                    >
                      Show
                    </Button>
                    <Button
                      variant={playbackShowPitchGraph ? 'outline' : 'default'}
                      onClick={() => mutate({ playback_show_pitch_graph: false })}
                      className={getFocusClassName(NAV.playback.pitchGraph, 1)}
                    >
                      Hide
                    </Button>
                  </ButtonGroup>
                </Field>

                <Field>
                  <Label>Moving backgrounds</Label>
                  <Hint>
                    Enable animated playback backgrounds (disable for maximum tablet performance)
                  </Hint>
                  <ButtonGroup>
                    <Button
                      variant={playbackMovingBackgrounds ? 'default' : 'outline'}
                      onClick={() => mutate({ playback_moving_backgrounds: true })}
                      className={getFocusClassName(NAV.playback.movingBackgrounds, 0)}
                    >
                      On
                    </Button>
                    <Button
                      variant={playbackMovingBackgrounds ? 'outline' : 'default'}
                      onClick={() => mutate({ playback_moving_backgrounds: false })}
                      className={getFocusClassName(NAV.playback.movingBackgrounds, 1)}
                    >
                      Off
                    </Button>
                  </ButtonGroup>
                </Field>

                <Field>
                  <Label>Audio decode</Label>
                  <Hint>
                    Client MP3 uses browser decode; Server PCM serves preconverted WAV stems to
                    reduce decode load on weak tablets
                  </Hint>
                  <ButtonGroup>
                    <Button
                      variant={playbackAudioDecodeMode === 'client_mp3' ? 'default' : 'outline'}
                      onClick={() => mutate({ playback_audio_decode_mode: 'client_mp3' })}
                      className={getFocusClassName(NAV.playback.audioDecodeMode, 0)}
                    >
                      Client MP3
                    </Button>
                    <Button
                      variant={playbackAudioDecodeMode === 'server_pcm' ? 'default' : 'outline'}
                      onClick={() => mutate({ playback_audio_decode_mode: 'server_pcm' })}
                      className={getFocusClassName(NAV.playback.audioDecodeMode, 1)}
                    >
                      Server PCM
                    </Button>
                  </ButtonGroup>
                </Field>

                <Field>
                  <Label>Queue warmup cache</Label>
                  <Hint>
                    Host pre-decodes upcoming songs in the queue; disable this if weak tablets
                    become unstable
                  </Hint>
                  <ButtonGroup>
                    <Button
                      variant={playbackWarmupCacheEnabled ? 'default' : 'outline'}
                      onClick={() => mutate({ playback_warmup_cache_enabled: true })}
                      className={getFocusClassName(NAV.playback.warmupCache, 0)}
                    >
                      On
                    </Button>
                    <Button
                      variant={playbackWarmupCacheEnabled ? 'outline' : 'default'}
                      onClick={() => mutate({ playback_warmup_cache_enabled: false })}
                      className={getFocusClassName(NAV.playback.warmupCache, 1)}
                    >
                      Off
                    </Button>
                  </ButtonGroup>
                </Field>

                <Field>
                  <Label>Sticky predecode buffer</Label>
                  <Hint>
                    Keep current + next decoded audio in memory for smoother transitions (uses more
                    RAM)
                  </Hint>
                  <ButtonGroup>
                    <Button
                      variant={playbackStickyPredecode ? 'outline' : 'default'}
                      onClick={() => mutate({ playback_sticky_predecode: false })}
                      className={getFocusClassName(NAV.playback.stickyPredecode, 0)}
                    >
                      Off
                    </Button>
                    <Button
                      variant={playbackStickyPredecode ? 'default' : 'outline'}
                      onClick={() => mutate({ playback_sticky_predecode: true })}
                      className={getFocusClassName(NAV.playback.stickyPredecode, 1)}
                    >
                      On
                    </Button>
                  </ButtonGroup>
                </Field>

                <Field>
                  <Label>Fast start (instrumental first)</Label>
                  <Hint>
                    Start playback as soon as instrumental is ready, then fade in guide vocals once
                    decoded
                  </Hint>
                  <ButtonGroup>
                    <Button
                      variant={playbackFastStartInstrumentalFirst ? 'outline' : 'default'}
                      onClick={() => mutate({ playback_fast_start_instrumental_first: false })}
                      className={getFocusClassName(NAV.playback.fastStart, 0)}
                    >
                      Off
                    </Button>
                    <Button
                      variant={playbackFastStartInstrumentalFirst ? 'default' : 'outline'}
                      onClick={() => mutate({ playback_fast_start_instrumental_first: true })}
                      className={getFocusClassName(NAV.playback.fastStart, 1)}
                    >
                      On
                    </Button>
                  </ButtonGroup>
                </Field>

                <Field>
                  <Label>Stem cache warmup</Label>
                  <Hint>
                    Background precompute for analyzed songs so playback starts faster on slower
                    devices
                  </Hint>
                  <p className="text-xs text-muted-foreground">
                    {formatWarmupProgress(warmupStatus?.stems)}
                  </p>
                  <Button
                    variant="outline"
                    className={getFocusClassName(NAV.playback.warmStems)}
                    onClick={() => {
                      void startStemWarmup();
                    }}
                  >
                    Warm Stem Cache Now
                  </Button>
                </Field>

                <Field>
                  <Label>Server PCM cache warmup</Label>
                  <Hint>
                    Pre-convert cached stems to WAV for server PCM mode. Estimated extra disk:{' '}
                    {estimatedPcmSizeLabel} across ~{estimatedSongCount} songs (4-min/song estimate)
                    {playbackPerformanceMode ? ' (performance profile)' : ' (full-quality profile)'}
                    .
                  </Hint>
                  <p className="text-xs text-muted-foreground">
                    {formatWarmupProgress(warmupStatus?.server_pcm)}
                  </p>
                  <Button
                    variant="outline"
                    className={getFocusClassName(NAV.playback.warmServerPcm)}
                    onClick={() => {
                      void startServerPcmWarmup();
                    }}
                  >
                    Warm Server PCM Cache Now
                  </Button>
                </Field>

                <Field>
                  <Label>{t('settings.extras.lineFeedback')}</Label>
                  <Hint>{t('settings.extras.lineFeedbackHint')}</Hint>
                  <ButtonGroup>
                    <Button
                      variant={config?.playback_line_feedback === true ? 'outline' : 'default'}
                      onClick={() => mutate({ playback_line_feedback: false })}
                      className={getFocusClassName(NAV.playback.lineFeedback, 0)}
                    >
                      {t('settings.extras.off')}
                    </Button>
                    <Button
                      variant={config?.playback_line_feedback === true ? 'default' : 'outline'}
                      onClick={() => mutate({ playback_line_feedback: true })}
                      className={getFocusClassName(NAV.playback.lineFeedback, 1)}
                    >
                      {t('settings.extras.on')}
                    </Button>
                  </ButtonGroup>
                </Field>

                <Field>
                  <Label>{t('settings.extras.resultBreakdown')}</Label>
                  <Hint>{t('settings.extras.resultBreakdownHint')}</Hint>
                  <ButtonGroup>
                    <Button
                      variant={config?.playback_result_breakdown === true ? 'outline' : 'default'}
                      onClick={() => mutate({ playback_result_breakdown: false })}
                      className={getFocusClassName(NAV.playback.resultBreakdown, 0)}
                    >
                      {t('settings.extras.off')}
                    </Button>
                    <Button
                      variant={config?.playback_result_breakdown === true ? 'default' : 'outline'}
                      onClick={() => mutate({ playback_result_breakdown: true })}
                      className={getFocusClassName(NAV.playback.resultBreakdown, 1)}
                    >
                      {t('settings.extras.on')}
                    </Button>
                  </ButtonGroup>
                </Field>

                <Field>
                  <Label>{t('settings.extras.rhythmScoring')}</Label>
                  <Hint>{t('settings.extras.rhythmScoringHint')}</Hint>
                  <ButtonGroup>
                    <Button
                      variant={config?.playback_rhythm_scoring === true ? 'outline' : 'default'}
                      onClick={() => mutate({ playback_rhythm_scoring: false })}
                      className={getFocusClassName(NAV.playback.rhythmScoring, 0)}
                    >
                      {t('settings.extras.off')}
                    </Button>
                    <Button
                      variant={config?.playback_rhythm_scoring === true ? 'default' : 'outline'}
                      onClick={() => mutate({ playback_rhythm_scoring: true })}
                      className={getFocusClassName(NAV.playback.rhythmScoring, 1)}
                    >
                      {t('settings.extras.on')}
                    </Button>
                  </ButtonGroup>
                </Field>

                <Field>
                  <Label>{t('settings.extras.micEcho')}</Label>
                  <Hint>{t('settings.extras.micEchoHint')}</Hint>
                  <ButtonGroup>
                    <Button
                      variant={config?.mic_echo === true ? 'outline' : 'default'}
                      onClick={() => mutate({ mic_echo: false })}
                      className={getFocusClassName(NAV.playback.micEcho, 0)}
                    >
                      {t('settings.extras.off')}
                    </Button>
                    <Button
                      variant={config?.mic_echo === true ? 'default' : 'outline'}
                      onClick={() => mutate({ mic_echo: true })}
                      className={getFocusClassName(NAV.playback.micEcho, 1)}
                    >
                      {t('settings.extras.on')}
                    </Button>
                  </ButtonGroup>
                </Field>
              </FieldGroup>
            </div>
          </TabsContent>

          <TabsContent value="analysis" className="mt-4">
            <FieldGroup>
              <Field>
                <Label htmlFor="separator-1">{t('settings.vocalSeparator')}</Label>
                <Hint>{t('settings.howVocalsAreSplitFromTheMusic')}</Hint>
                <SettingsSelect
                  id="settings.separator1"
                  label={t('settings.separator')}
                  placeholder={t('settings.selectASeparator')}
                  value={analysis.separator}
                  options={SEPARATORS}
                  triggerClassName={getFocusClassName(analysisNav.separator)}
                  onValueChange={(separator) => mutate({ separator })}
                />
              </Field>

              <Field>
                <Label htmlFor="asr-engine-1">{t('settings.transcriptionModel')}</Label>
                <Hint>{t('settings.turnsTheVocalsIntoLyrics')}</Hint>
                <SettingsSelect
                  id="settings.asrEngine1"
                  label={t('settings.asrEngine')}
                  placeholder={t('settings.selectAnEngine')}
                  value={asrEngine}
                  options={ASR_ENGINES}
                  triggerClassName={getFocusClassName(analysisNav.asrEngine)}
                  onValueChange={(asr_engine) => mutate({ asr_engine })}
                />
              </Field>

              {!isParakeet && (
                <>
                  <Field>
                    <Label htmlFor="model-1">{t('settings.modelSize')}</Label>
                    <Hint>{t('settings.smallerModelsAreFasterButDescription')}</Hint>
                    <SettingsSelect
                      id="settings.model1"
                      label={t('settings.modelSize')}
                      placeholder={t('settings.selectAModelSize')}
                      value={analysis.whisperModel}
                      options={modelOptions}
                      triggerClassName={getFocusClassName(analysisNav.whisperModel)}
                      onValueChange={(whisper_model) => mutate({ whisper_model })}
                    />
                  </Field>

                  <Field>
                    <Label>{t('settings.beamSize')}</Label>
                    <Hint>{t('settings.higherValuesImproveAccuracyAtDescription')}</Hint>
                    <NumberButtonGroup
                      name="beam_size"
                      value={beamSize}
                      segment={analysisNav.beamSize}
                      getFocusClassName={getFocusClassName}
                      onChange={(beam_size) => mutate({ beam_size })}
                    />
                  </Field>
                </>
              )}

              <Field>
                <Label htmlFor="align-backend-1">{t('settings.alignmentModel')}</Label>
                <Hint>{t('settings.howEachWordIsTimedDescription')}</Hint>
                <SettingsSelect
                  id="settings.alignBackend1"
                  label={t('settings.forcedAlignment')}
                  placeholder={t('settings.selectAnAlignmentBackend')}
                  value={analysis.alignBackend}
                  options={ALIGN_BACKENDS}
                  triggerClassName={getFocusClassName(analysisNav.alignBackend)}
                  onValueChange={(align_backend) => mutate({ align_backend })}
                />
              </Field>

              <Field>
                <Label>{t('settings.autoAnalyze')}</Label>
                <Hint>{t('settings.automaticallyQueueEveryUnanalyzedSongDescription')}</Hint>
                <ButtonGroup>
                  <Button
                    variant={analysis.autoAnalyze ? 'outline' : 'default'}
                    onClick={() => mutate({ auto_analyze: false })}
                    className={getFocusClassName(analysisNav.autoAnalyze, 0)}
                  >
                    {t('common.states.off')}
                  </Button>
                  <Button
                    variant={analysis.autoAnalyze ? 'default' : 'outline'}
                    onClick={() => mutate({ auto_analyze: true })}
                    className={getFocusClassName(analysisNav.autoAnalyze, 1)}
                  >
                    {t('common.states.on')}
                  </Button>
                </ButtonGroup>
              </Field>

              <Field>
                <Label>{t('settings.vocalDetectionSensitivity')}</Label>
                <Hint>
                  {t('settings.howLoudTheVocalsMustDescription', {
                    value1: vocalThresholdDisplayPct,
                  })}
                </Hint>
                <Slider
                  min={0}
                  max={Math.round(VOCAL_THRESHOLD_MAX * 100)}
                  step={1}
                  value={[vocalThresholdDisplayPct]}
                  onValueChange={([pct]) => updateVocalThreshold(pct / 100)}
                  className={getFocusClassName(analysisNav.vocalThreshold)}
                />
              </Field>

              <Field>
                <Label>{t('settings.batchSize')}</Label>
                <Hint>{t('settings.higherValuesUseMoreMemoryDescription')}</Hint>
                <NumberButtonGroup
                  name="batch_size"
                  value={batchSize}
                  segment={analysisNav.batchSize}
                  getFocusClassName={getFocusClassName}
                  onChange={(batch_size) => mutate({ batch_size })}
                />
              </Field>
            </FieldGroup>
          </TabsContent>

          <TabsContent value="library" className="mt-4">
            <FieldGroup>
              <Field>
                <Label>Auto rescan library</Label>
                <Hint>
                  Automatically rescan your library on an interval (
                  {autoRescanSeconds > 0 ? `every ${autoRescanSeconds} seconds` : 'disabled'})
                </Hint>
                <Slider
                  min={AUTO_RESCAN_SECONDS_MIN}
                  max={AUTO_RESCAN_SECONDS_MAX}
                  step={AUTO_RESCAN_SECONDS_STEP}
                  value={[autoRescanSeconds]}
                  onValueChange={([seconds]) => updateAutoRescanSeconds(seconds)}
                  className={getFocusClassName(NAV.library.autoRescan)}
                />
              </Field>

              <Field>
                <Label>Auto analyze new content</Label>
                <Hint>Automatically analyze songs and videos newly discovered during scans</Hint>
                <ButtonGroup>
                  <Button
                    variant={autoAnalyzeNewContent ? 'outline' : 'default'}
                    onClick={() => mutate({ auto_analyze_new_content: false })}
                    className={getFocusClassName(NAV.library.autoAnalyzeNewContent, 0)}
                  >
                    Off
                  </Button>
                  <Button
                    variant={autoAnalyzeNewContent ? 'default' : 'outline'}
                    onClick={() => mutate({ auto_analyze_new_content: true })}
                    className={getFocusClassName(NAV.library.autoAnalyzeNewContent, 1)}
                  >
                    On
                  </Button>
                </ButtonGroup>
              </Field>

              <Field>
                <Label>{t('settings.songRequests.videos')}</Label>
                <Hint>{t('settings.songRequests.videosHint')}</Hint>
                <ButtonGroup>
                  <Button
                    variant={library.requestVideos ? 'outline' : 'default'}
                    onClick={() => mutate({ song_request_videos: false })}
                    className={getFocusClassName(NAV.library.requestVideos, 0)}
                  >
                    {t('settings.songRequests.audioOnly')}
                  </Button>
                  <Button
                    variant={library.requestVideos ? 'default' : 'outline'}
                    onClick={() => mutate({ song_request_videos: true })}
                    className={getFocusClassName(NAV.library.requestVideos, 1)}
                  >
                    {t('settings.songRequests.musicVideo')}
                  </Button>
                </ButtonGroup>
              </Field>
            </FieldGroup>
          </TabsContent>

          <TabsContent value="karaoke" className="mt-4">
            <FieldGroup>
              <Field>
                <Label>Karaoke session mode</Label>
                <Hint>Enable host/guest phone control mode</Hint>
                <ButtonGroup>
                  <Button
                    variant={karaokeEnabled ? 'default' : 'outline'}
                    onClick={() => mutate({ karaoke_enabled: true })}
                    className={getFocusClassName(NAV.karaoke.enabled, 0)}
                  >
                    On
                  </Button>
                  <Button
                    variant={karaokeEnabled ? 'outline' : 'default'}
                    onClick={() => mutate({ karaoke_enabled: false })}
                    className={getFocusClassName(NAV.karaoke.enabled, 1)}
                  >
                    Off
                  </Button>
                </ButtonGroup>
              </Field>

              <Field>
                <Label>Karaoke join code</Label>
                <Hint>Guests join with this PIN on their phones</Hint>
                <Input
                  value={karaokePinValue}
                  onChange={(event) => setKaraokePinDraft(event.target.value)}
                  onBlur={commitKaraokePin}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      commitKaraokePin();
                    }
                  }}
                  placeholder={DEFAULT_KARAOKE_PIN}
                  className={getFocusClassName(NAV.karaoke.pin)}
                />
              </Field>

              <Field>
                <Label>Host display name</Label>
                <Hint>Name shown when host controls the session</Hint>
                <Input
                  value={karaokeDisplayNameValue}
                  onChange={(event) => setKaraokeDisplayNameDraft(event.target.value)}
                  onBlur={commitKaraokeDisplayName}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      commitKaraokeDisplayName();
                    }
                  }}
                  placeholder={DEFAULT_KARAOKE_DISPLAY_NAME}
                  className={getFocusClassName(NAV.karaoke.displayName)}
                />
              </Field>

              <Field>
                <Label>Guest control permissions</Label>
                <Hint>Allow guests to use playback/settings/admin actions (not just queue)</Hint>
                <ButtonGroup>
                  <Button
                    variant={karaokeAllowGuestControls ? 'default' : 'outline'}
                    onClick={() => mutate({ karaoke_allow_guest_controls: true })}
                    className={getFocusClassName(NAV.karaoke.allowGuestControls, 0)}
                  >
                    Allow
                  </Button>
                  <Button
                    variant={karaokeAllowGuestControls ? 'outline' : 'default'}
                    onClick={() => mutate({ karaoke_allow_guest_controls: false })}
                    className={getFocusClassName(NAV.karaoke.allowGuestControls, 1)}
                  >
                    Queue Only
                  </Button>
                </ButtonGroup>
              </Field>

              <Field>
                <Label>{t('settings.songRequests.guestListLimit')}</Label>
                <Hint>{t('settings.songRequests.guestListLimitHint')}</Hint>
                <ButtonGroup className="flex-wrap">
                  {GUEST_LIST_LIMIT_OPTIONS.map((option, index) => (
                    <Button
                      key={guestListLimitKey(option)}
                      variant={
                        guestListLimitKey(option) === guestListLimitKey(karaoke.guestListLimit)
                          ? 'default'
                          : 'outline'
                      }
                      onClick={() => mutate({ song_request_guest_list_limit: option })}
                      className={getFocusClassName(NAV.karaoke.guestListLimit, index)}
                    >
                      {guestListLimitLabel(option)}
                    </Button>
                  ))}
                </ButtonGroup>
              </Field>

              <Field>
                <Label>{t('settings.extras.fairRotation')}</Label>
                <Hint>{t('settings.extras.fairRotationHint')}</Hint>
                <ButtonGroup>
                  <Button
                    variant={config?.karaoke_fair_rotation === true ? 'outline' : 'default'}
                    onClick={() => mutate({ karaoke_fair_rotation: false })}
                    className={getFocusClassName(NAV.karaoke.fairRotation, 0)}
                  >
                    {t('settings.extras.off')}
                  </Button>
                  <Button
                    variant={config?.karaoke_fair_rotation === true ? 'default' : 'outline'}
                    onClick={() => mutate({ karaoke_fair_rotation: true })}
                    className={getFocusClassName(NAV.karaoke.fairRotation, 1)}
                  >
                    {t('settings.extras.on')}
                  </Button>
                </ButtonGroup>
              </Field>

              <Field>
                <Label>{t('settings.extras.reactions')}</Label>
                <Hint>{t('settings.extras.reactionsHint')}</Hint>
                <ButtonGroup>
                  <Button
                    variant={config?.karaoke_reactions === true ? 'outline' : 'default'}
                    onClick={() => mutate({ karaoke_reactions: false })}
                    className={getFocusClassName(NAV.karaoke.reactions, 0)}
                  >
                    {t('settings.extras.off')}
                  </Button>
                  <Button
                    variant={config?.karaoke_reactions === true ? 'default' : 'outline'}
                    onClick={() => mutate({ karaoke_reactions: true })}
                    className={getFocusClassName(NAV.karaoke.reactions, 1)}
                  >
                    {t('settings.extras.on')}
                  </Button>
                </ButtonGroup>
              </Field>

              <Field>
                <Label>{t('settings.extras.countdown')}</Label>
                <Hint>{t('settings.extras.countdownHint')}</Hint>
                <ButtonGroup>
                  <Button
                    variant={config?.karaoke_countdown === false ? 'default' : 'outline'}
                    onClick={() => mutate({ karaoke_countdown: false })}
                    className={getFocusClassName(NAV.karaoke.countdown, 0)}
                  >
                    {t('settings.extras.off')}
                  </Button>
                  <Button
                    variant={config?.karaoke_countdown === false ? 'outline' : 'default'}
                    onClick={() => mutate({ karaoke_countdown: true })}
                    className={getFocusClassName(NAV.karaoke.countdown, 1)}
                  >
                    {t('settings.extras.on')}
                  </Button>
                </ButtonGroup>
              </Field>
            </FieldGroup>
          </TabsContent>

          <TabsContent value="log" className="mt-4">
            <LogViewer />
          </TabsContent>
        </Tabs>

        <div className="flex flex-col-reverse gap-2 border-t pt-4 sm:flex-row sm:justify-end">
          <Button
            variant="ghost"
            onClick={resetDefaults}
            className={getFocusClassName(footerSegment, 0)}
          >
            {t('settings.restoreDefaults')}
          </Button>
          <Button variant="outline" onClick={close} className={getFocusClassName(footerSegment, 1)}>
            {t('common.actions.close')}
          </Button>
        </div>
      </div>
    </div>
  );
};
