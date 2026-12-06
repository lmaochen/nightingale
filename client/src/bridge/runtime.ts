/**
 * Single source of truth for `invoke`/`listen`/`Channel` so the bridge layer
 * works identically in two transports:
 *  - Tauri: uses `@tauri-apps/api/core` + `/event` directly.
 *  - Web: posts JSON to `/api/cmd/<name>` and multiplexes events over a single
 *    `/ws` connection.
 *
 * Detection happens once at module-eval. Switching transports requires a full
 * page reload, which matches Tauri's existing semantics (no IPC hot-swap).
 */

import { Channel as TauriChannel, invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen, type UnlistenFn } from '@tauri-apps/api/event';

export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export type EventCallback<T> = (event: { payload: T }) => void;

type InvokeArgs = Record<string, unknown> | undefined;

// ─── Web transport ──────────────────────────────────────────────────────────

/**
 * Web-side `Channel` lookalike. The Tauri `Channel` is used by mic capture to
 * stream high-rate PCM frames over IPC; the web build never crosses the
 * bridge for that path (the browser owns the mic), so this class only needs
 * to satisfy the type at construction time and not actually carry traffic.
 */
class WebChannel {
  onmessage: ((message: unknown) => void) | null = null;
}

const nativeCommands = new Set([
  'frontend_ready',
  'window_immersive',
  'minimize_window',
  'load_window_state',
  'track_window_state',
  'import_custom_background',
  'get_media_endpoint',
  'remote_control_info',
  'list_microphones',
  'start_mic_capture',
  'set_mic_monitoring',
  'stop_mic_capture',
]);

const apiCall = async (name: string, args: InvokeArgs): Promise<unknown> => {
  const res = await fetch(`/api/cmd/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args ?? {}),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(body || `HTTP ${res.status}`);
  }

  if (res.status === 204) {
    return undefined;
  }

  const body: unknown = await res.json();
  return body;
};

type WsEnvelope = {
  type: string;
  payload?: unknown;
};

type WsListener = (payload: unknown) => void;

/** Server notice that this client fell behind the broadcast and lost events. */
const EVENTS_LAGGED = 'events-lagged';
const RECONNECT_DELAYS_MS = [500, 1000, 2000, 5000];

let socket: WebSocket | null = null;
let connecting: Promise<WebSocket> | null = null;
let hasConnected = false;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
const wsListeners = new Map<string, Set<WsListener>>();
const resyncListeners = new Set<() => void>();

function notifyResync(): void {
  for (const fn of resyncListeners) {
    try {
      fn();
    } catch {
      // Listeners must not break the fan-out loop.
    }
  }
}

const wsUrl = (): string => {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';

  return `${proto}//${window.location.host}/ws`;
};

function parseWsEnvelope(data: unknown): WsEnvelope | null {
  let parsed: unknown;

  try {
    parsed = typeof data === 'string' ? JSON.parse(data) : null;
  } catch {
    return null;
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('type' in parsed) ||
    typeof parsed.type !== 'string'
  ) {
    return null;
  }

  return {
    type: parsed.type,
    payload: 'payload' in parsed ? parsed.payload : undefined,
  };
}

function dispatchWsMessage(message: MessageEvent<unknown>): void {
  const envelope = parseWsEnvelope(message.data);
  if (!envelope) {
    return;
  }

  if (envelope.type === EVENTS_LAGGED) {
    notifyResync();
    return;
  }

  const subscribers = wsListeners.get(envelope.type);
  if (!subscribers) {
    return;
  }

  for (const fn of subscribers) {
    try {
      fn(envelope.payload);
    } catch {
      // Listeners must not break the fan-out loop.
    }
  }
}

const ensureSocket = (): Promise<WebSocket> => {
  if (socket && socket.readyState === WebSocket.OPEN) {
    return Promise.resolve(socket);
  }

  if (connecting) {
    return connecting;
  }

  connecting = new Promise((resolve, reject) => {
    const next = new WebSocket(wsUrl());

    next.addEventListener('open', () => {
      socket = next;
      connecting = null;
      reconnectAttempt = 0;
      // Anything emitted while the socket was down is gone, so mirrors reload.
      if (hasConnected) {
        notifyResync();
      }
      hasConnected = true;
      resolve(next);
    });

    next.addEventListener('error', (error) => {
      connecting = null;
      reject(error);
    });

    next.addEventListener('close', () => {
      if (socket === next) {
        socket = null;
      }
      scheduleReconnect();
    });

    next.addEventListener('message', dispatchWsMessage);
  });

  return connecting;
};

/**
 * Phones drop the socket whenever the screen locks or the network changes.
 * Keep it open for as long as anything listens, backing off while the server
 * is unreachable.
 */
function scheduleReconnect(): void {
  if (reconnectTimer !== undefined || wsListeners.size === 0) {
    return;
  }

  const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    reopenSocket();
  }, delay);
}

function reopenSocket(): void {
  if (socket !== null || wsListeners.size === 0) {
    return;
  }

  ensureSocket().catch(() => {
    // The close handler has already scheduled the next attempt.
  });
}

if (!isTauri && typeof document !== 'undefined') {
  // A backgrounded tab throttles timers; reconnect as soon as it is looked at.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      reopenSocket();
    }
  });
}

const webListen = async (event: string, cb: EventCallback<unknown>): Promise<UnlistenFn> => {
  // Wait for the WS to actually open before resolving. Server-side events go
  // out over a `tokio::broadcast` channel that only delivers to clients with
  // an active outbound task, so anything emitted before this socket finishes
  // its handshake is gone forever. Awaiting here lets call sites do
  // `await listen(...); invoke(...)` and trust that the invoke can't race
  // ahead of the subscription. Failures fall through so the listener is still
  // registered for a later reconnect attempt.
  try {
    await ensureSocket();
  } catch {
    // Server might be down momentarily; the next attempt re-opens.
  }

  let subscribers = wsListeners.get(event);

  if (!subscribers) {
    subscribers = new Set();
    wsListeners.set(event, subscribers);
  }

  const wrapped: WsListener = (payload) => cb({ payload });

  subscribers.add(wrapped);

  if (socket === null) {
    scheduleReconnect();
  }

  return () => {
    const set = wsListeners.get(event);

    set?.delete(wrapped);

    if (set && set.size === 0) {
      wsListeners.delete(event);
    }
  };
};

// ─── Exports ────────────────────────────────────────────────────────────────

export function invoke<T>(name: string, args?: InvokeArgs): Promise<T>;
export function invoke(name: string, args?: InvokeArgs): Promise<unknown> {
  if (!isTauri) {
    return apiCall(name, args);
  }
  if (nativeCommands.has(name)) {
    return tauriInvoke(name, args);
  }
  return tauriInvoke('dispatch_command', { name, payload: args ?? {} });
}

/**
 * Command that must still reach the server while the page is being torn down.
 * A plain `fetch` is dropped when the tab closes, so the web transport uses a
 * beacon instead. Only for small bodies (browsers cap beacons at 64 KiB).
 */
export const invokeOnUnload = (name: string, args?: InvokeArgs): void => {
  if (isTauri) {
    void invoke(name, args).catch(() => undefined);
    return;
  }

  const body = new Blob([JSON.stringify(args ?? {})], { type: 'application/json' });
  if (!navigator.sendBeacon(`/api/cmd/${name}`, body)) {
    void invoke(name, args).catch(() => undefined);
  }
};

export function listen<T>(event: string, cb: EventCallback<T>): Promise<UnlistenFn>;
export function listen(event: string, cb: EventCallback<unknown>): Promise<UnlistenFn> {
  return isTauri ? tauriListen(event, cb) : webListen(event, cb);
}

/**
 * Fires when the event stream lost continuity (the socket reconnected, or the
 * server reported dropped events), so anything mirrored from events must be
 * reloaded. Native IPC never drops events, so this stays silent on desktop.
 */
export const onEventsResynced = (callback: () => void): UnlistenFn => {
  resyncListeners.add(callback);

  return () => {
    resyncListeners.delete(callback);
  };
};

export type RuntimeChannel<T> = { onmessage: ((message: T) => void) | null };

export function createChannel<T>(): RuntimeChannel<T> {
  return isTauri ? new TauriChannel<T>() : new WebChannel();
}

export type { UnlistenFn };
