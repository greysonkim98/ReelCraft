import { EventEmitter } from 'node:events';
import type { ChatAck, ChatMessage } from '@reelcraft/shared';
import type { Socket } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatConnection, mergeMessages, type ChatStatus } from './chat';

class FakeSocket extends EventEmitter {
  connected = false;
  sent: { event: string; payload: unknown }[] = [];
  disconnected = false;
  ackWith: ChatAck | null = null;
  override emit(event: string, ...args: unknown[]): boolean {
    if (event.startsWith('chat:')) {
      this.sent.push({ event, payload: args[0] });
      const ack = args[1];
      if (typeof ack === 'function' && this.ackWith) ack(this.ackWith);
      return true;
    }
    return super.emit(event, ...args);
  }
  /** Server -> client event. */
  push(event: string, payload?: unknown) {
    super.emit(event, payload);
  }
  disconnect() {
    const was = this.connected;
    this.connected = false;
    this.disconnected = true;
    if (was) super.emit('disconnect');
    return this as unknown as Socket;
  }
  open() {
    this.connected = true;
    super.emit('connect');
  }
  refuse(message: string) {
    super.emit('connect_error', new Error(message));
  }
}

function setup(options: { hidden?: boolean; autoOpen?: boolean } = {}) {
  let hidden = options.hidden ?? false;
  let onChange: (() => void) | null = null;
  const visibility = {
    hidden: () => hidden,
    subscribe(cb: () => void) {
      onChange = cb;
      return () => (onChange = null);
    },
  };
  const sockets: FakeSocket[] = [];
  const connect = vi.fn((_token: string) => {
    const s = new FakeSocket();
    sockets.push(s);
    if (options.autoOpen !== false) queueMicrotask(() => s.open());
    return s as unknown as Socket;
  });
  const statuses: ChatStatus[] = [];
  const messages: ChatMessage[] = [];
  const onConnected = vi.fn();
  const chat = createChatConnection({
    getToken: async () => 'token',
    connect,
    visibility,
    onMessage: (m) => messages.push(m),
    onStatus: (s) => statuses.push(s),
    onConnected,
    heartbeatMs: 1000,
    retryDelaysMs: [500],
    ackTimeoutMs: 1000,
  });
  const setHidden = (value: boolean) => {
    hidden = value;
    onChange?.();
  };
  return { chat, sockets, connect, statuses, messages, onConnected, setHidden };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const msg = (id: string, createdAt: number, text = id): ChatMessage => ({
  id,
  threadUid: 'alice',
  from: 'user',
  senderUid: 'alice',
  senderEmail: null,
  text,
  createdAt,
});

afterEach(() => vi.useRealTimers());

describe('chat connection', () => {
  it('connects on start, forwards live messages and reports status', async () => {
    const { chat, sockets, statuses, messages, onConnected } = setup();
    chat.start();
    await flush();
    expect(statuses).toEqual(['connecting', 'online']);
    expect(onConnected).toHaveBeenCalledOnce();
    sockets[0]!.push('chat:message', msg('m1', 1));
    expect(messages.map((m) => m.id)).toEqual(['m1']);
    chat.close();
  });

  it('sends with the recipient only when one is given and returns the server ack', async () => {
    const { chat, sockets } = setup();
    chat.start();
    await flush();
    sockets[0]!.ackWith = { ok: true, message: msg('m1', 1, 'hi') };
    expect(await chat.send('hi')).toMatchObject({ ok: true });
    await chat.send('reply', 'alice');
    expect(sockets[0]!.sent).toEqual([
      { event: 'chat:send', payload: { text: 'hi' } },
      { event: 'chat:send', payload: { text: 'reply', toUid: 'alice' } },
    ]);
    chat.close();
  });

  it('times out when the server never confirms a message', async () => {
    const { chat } = setup();
    chat.start();
    await flush();
    expect(await chat.send('lost')).toMatchObject({ ok: false, code: 'TIMEOUT' });
    chat.close();
  });

  it('sends a heartbeat only while connected', async () => {
    vi.useFakeTimers();
    const { chat, sockets, setHidden } = setup();
    chat.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(sockets[0]!.sent.filter((e) => e.event === 'chat:active')).toHaveLength(3);
    setHidden(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sockets[0]!.sent.filter((e) => e.event === 'chat:active')).toHaveLength(3);
    chat.close();
  });

  it('drops the socket when the tab is hidden and reconnects when it is visible again', async () => {
    const { chat, sockets, statuses, onConnected, setHidden } = setup();
    chat.start();
    await flush();
    setHidden(true);
    expect(sockets[0]!.disconnected).toBe(true);
    expect(statuses.at(-1)).toBe('paused');
    setHidden(false);
    await flush();
    expect(sockets).toHaveLength(2);
    expect(statuses.at(-1)).toBe('online');
    expect(onConnected).toHaveBeenCalledTimes(2); // the page reloads history it may have missed
    chat.close();
  });

  it('does not connect while started in a hidden tab', async () => {
    const { chat, connect, statuses } = setup({ hidden: true });
    chat.start();
    await flush();
    expect(connect).not.toHaveBeenCalled();
    expect(statuses).toEqual(['paused']);
    chat.close();
  });

  it('reconnects right away after the server closes the socket at its maximum lifetime', async () => {
    const { chat, sockets } = setup();
    chat.start();
    await flush();
    sockets[0]!.push('session:expired', { reason: 'max' });
    sockets[0]!.disconnect();
    await flush();
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.connected).toBe(true);
    chat.close();
  });

  it('retries after a network failure but gives up on a refused account', async () => {
    vi.useFakeTimers();
    const { chat, sockets, connect, statuses } = setup({ autoOpen: false });
    chat.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.refuse('websocket error');
    expect(statuses.at(-1)).toBe('offline');
    await vi.advanceTimersByTimeAsync(500);
    expect(connect).toHaveBeenCalledTimes(2);
    sockets[1]!.refuse('UNAUTHENTICATED');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(await chat.send('hi')).toMatchObject({ ok: false, code: 'OFFLINE' });
    chat.close();
  });

  it('close() stops everything and ignores a socket that opens afterwards', async () => {
    const { chat, sockets, connect } = setup({ autoOpen: false });
    chat.start();
    await flush();
    chat.close();
    sockets[0]!.open();
    expect(sockets[0]!.disconnected).toBe(true);
    await flush();
    expect(connect).toHaveBeenCalledOnce();
  });
});

describe('mergeMessages', () => {
  it('removes duplicates and keeps time order', () => {
    const merged = mergeMessages([msg('b', 2), msg('a', 1)], [msg('b', 2, 'b again'), msg('c', 3)]);
    expect(merged.map((m) => m.id)).toEqual(['a', 'b', 'c']);
    expect(merged[1]!.text).toBe('b again');
  });
});
