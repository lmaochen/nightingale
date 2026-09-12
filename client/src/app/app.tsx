import './app.css';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Routes, Route } from 'react-router';

import { UPDATES_SUPPORTED } from '@/bridge/platform';
import { MenuIndex, MenuLayout } from '@/features/menu/menu';
import { MenuFocusProvider } from '@/features/menu/providers/menu-focus-context';
import { useDowntifyQueueSync } from '@/features/playback/hooks/use-downtify-queue-sync';
import { useKaraokeHostAutoplay } from '@/features/playback/hooks/use-karaoke-host-autoplay';
import { Playback } from '@/features/playback/playback';
import { SettingsPage } from '@/features/settings/settings';
import { useUpdate } from '@/features/updates/queries/use-update';
import { KaraokeHostPage } from '@/pages/karaoke/host';
import { KaraokeJoinPage } from '@/pages/karaoke/join';
import { Toaster } from '@/shared/components/ui/sonner';
import { TooltipProvider } from '@/shared/components/ui/tooltip';
import { TauriAppShell } from '@/shared/components/window/title-bar';
import { useConfig } from '@/shared/config/use-config';

import { NavInputProvider } from './providers/nav-input-context';
import { ThemeProvider } from './providers/theme-context';

const queryClient = new QueryClient();

const UpdateAutoCheck = () => {
  useUpdate();

  return null;
};

const DowntifyQueueAutoSync = () => {
  useDowntifyQueueSync();

  return null;
};

const KaraokeHostAutoplay = () => {
  useKaraokeHostAutoplay();

  return null;
};

const InnerWrapper = () => (
  <>
    <MenuFocusProvider>
      <DowntifyQueueAutoSync />
      <BrowserRouter>
        <KaraokeHostAutoplay />
        <Routes>
          <Route path="/" element={<MenuLayout />}>
            <Route index element={<MenuIndex />} />
            <Route path="settings" element={<SettingsPage />} />
          </Route>
          <Route path="/playback" element={<Playback />} />
          <Route path="/host" element={<KaraokeHostPage />} />
          <Route path="/join" element={<KaraokeJoinPage />} />
        </Routes>
      </BrowserRouter>
    </MenuFocusProvider>
    <Toaster />
    {UPDATES_SUPPORTED && <UpdateAutoCheck />}
  </>
);

const ThemeWrapper = () => {
  const { data: config } = useConfig();

  return (
    <ThemeProvider defaultTheme={config?.dark_mode === false ? 'light' : 'dark'}>
      <TooltipProvider>
        <TauriAppShell>
          <InnerWrapper />
        </TauriAppShell>
      </TooltipProvider>
    </ThemeProvider>
  );
};

export const App = () => (
  <NavInputProvider>
    <QueryClientProvider client={queryClient}>
      <ThemeWrapper />
    </QueryClientProvider>
  </NavInputProvider>
);
