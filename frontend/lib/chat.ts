import type { ChatAck, ChatMessage, ChatThread } from '@reelcraft/shared';
import { io, type Socket } from 'socket.io-client';
import { API_URL } from './api';

/**
 * online: connected. connecting: opening a socket. paused: the tab is hidden, so the socket was
 * closed on purpose (an open socket keeps the server billed). offline: the server refused or cannot
 * be reached; a retry is scheduled unless the account itself was refused.
 */
export type ChatStatus = 'connecting' | 'online' | 'paused' | 'offline';

export interface PageVisibility {
  hidden(): boolean;
  subscribe(onChange: () => void): () => void;
}

export interface ChatConnectionOptions {
  getToken: () => Promise<string>;
  onMessage: (message: ChatMessage) => void;
  onThread?: (thread: ChatThread) => void;
  onStatus?: (status: ChatStatus) => void;
  /** After every successful connect: reload history, since messages may have arrived while away. */
  onConnected?: () => void;
  connect?: (token: string) => Socket;
  visibility?: PageVisibility;
  /** How often a visible page tells the server it is still there (the server idles out at 120 s). */
  heartbeatMs?: number;
  /** Delays between reconnect attempts after a failure; the last one repeats. */
  retryDelaysMs?: number[];
  ackTimeoutMs?: number;
}

export interface ChatConnection {
  start(): void;
  /** Staff pass the user's uid; a user's own messages need no recipient. */
  send(text: string, toUid?: string): Promise<ChatAck>;
  markRead(threadUid?: string): void;
  close(): void;
}

const defaultConnect = (token: string): Socket =>
  // reconnection off: this module decides when to reconnect (only while the page is visible).
  io(API_URL, { auth: { token }, transports: ['websocket'], reconnection: false });

const documentVisibility: PageVisibility = {
  hidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  subscribe(onChange) {
    if (typeof document === 'undefined') return () => {};
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  },
};

export function createChatConnection(opts: ChatConnectionOptions): ChatConnection {
  const connect = opts.connect ?? defaultConnect;
  const visibility = opts.visibility ?? documentVisibility;
  const heartbeatMs = opts.heartbeatMs ?? 60_000;
  const retryDelays = opts.retryDelaysMs ?? [2_000, 5_000, 15_000, 30_000];
  const ackTimeoutMs = opts.ackTimeoutMs ?? 10_000;

  let socket: Socket | null = null;
  let opening: Promise<Socket | null> | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let stopped = true;
  let refused = false;
  let unsubscribe: (() => void) | null = null;
  let status: ChatStatus | null = null;

  const setStatus = (next: ChatStatus) => {
    if (status === next) return;
    status = next;
    opts.onStatus?.(next);
  };
  const stopHeartbeat = () => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
  };
  const clearRetry = () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };
  const scheduleRetry = () => {
    clearRetry();
    if (stopped || refused || visibility.hidden()) return;
    const delay = retryDelays[Math.min(failures - 1, retryDelays.length - 1)] ?? 30_000;
    retryTimer = setTimeout(() => void open(), delay);
  };

  /** Drops the current socket without reconnecting (used when hiding or closing). */
  const drop = () => {
    stopHeartbeat();
    const s = socket;
    socket = null;
    opening = null;
    s?.removeAllListeners();
    s?.disconnect();
  };

  const open = (): Promise<Socket | null> => {
    if (socket?.connected) return Promise.resolve(socket);
    if (stopped || refused) return Promise.resolve(null);
    clearRetry();
    setStatus('connecting');
    opening ??= opts
      .getToken()
      .then(
        (token) =>
          new Promise<Socket | null>((resolve) => {
            const s = connect(token);
            s.on('connect', () => {
              if (stopped || visibility.hidden()) {
                // Hidden or closed while the socket was opening: do not keep it.
                s.removeAllListeners();
                s.disconnect();
                opening = null;
                resolve(null);
                return;
              }
              socket = s;
              opening = null;
              failures = 0;
              setStatus('online');
              stopHeartbeat();
              heartbeat = setInterval(() => s.emit('chat:active'), heartbeatMs);
              opts.onConnected?.();
              resolve(s);
            });
            s.on('connect_error', (err: Error) => {
              s.removeAllListeners();
              opening = null;
              failures += 1;
              // A refused account will be refused again; do not hammer the server.
              if (/UNAUTHENTICATED/.test(err?.message ?? '')) refused = true;
              setStatus('offline');
              scheduleRetry();
              resolve(null);
            });
            s.on('chat:message', (m: ChatMessage) => opts.onMessage(m));
            s.on('chat:thread', (t: ChatThread) => opts.onThread?.(t));
            s.on('disconnect', () => {
              if (socket !== s) return; // dropped on purpose
              stopHeartbeat();
              socket = null;
              opening = null;
              // The server closes every socket after its hard maximum: reconnect with a fresh token.
              if (visibility.hidden()) setStatus('paused');
              else void open();
            });
          }),
      )
      .catch(() => {
        opening = null;
        failures += 1;
        setStatus('offline');
        scheduleRetry();
        return null;
      });
    return opening;
  };

  const onVisibility = () => {
    if (stopped) return;
    if (visibility.hidden()) {
      clearRetry();
      drop();
      setStatus('paused');
    } else void open();
  };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      refused = false;
      unsubscribe = visibility.subscribe(onVisibility);
      if (visibility.hidden()) setStatus('paused');
      else void open();
    },
    async send(text, toUid) {
      const s = await open();
      if (!s) return { ok: false, code: 'OFFLINE', error: 'Chat is offline. Try again in a moment.' };
      return new Promise<ChatAck>((resolve) => {
        const timer = setTimeout(
          () => resolve({ ok: false, code: 'TIMEOUT', error: 'The message was not confirmed. Try again.' }),
          ackTimeoutMs,
        );
        s.emit('chat:send', { text, ...(toUid ? { toUid } : {}) }, (ack: ChatAck) => {
          clearTimeout(timer);
          resolve(ack);
        });
      });
    },
    markRead(threadUid) {
      if (socket?.connected) socket.emit('chat:read', threadUid ? { threadUid } : {});
    },
    close() {
      stopped = true;
      clearRetry();
      unsubscribe?.();
      unsubscribe = null;
      drop();
    },
  };
}

/** Adds messages by id, keeping order by time. The sender gets its message twice (ack + broadcast). */
export function mergeMessages(current: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byId = new Map(current.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}
