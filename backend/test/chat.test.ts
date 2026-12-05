import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChatAck, ChatMessage, ChatThread } from '@reelcraft/shared';
import pino from 'pino';
import request from 'supertest';
import { io as connect, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { loadEnv } from '../src/config/env';
import { createMemoryChatStore } from '../src/services/chat';
import { createMemoryProjectStore } from '../src/services/projects';
import { attachRealtime } from '../src/services/realtime';
import { createMemoryUserStore } from '../src/services/users';
import { createMemoryUsageStore } from '../src/services/usage';
import { fakeVerifier } from './helpers';

let server: Server;
let url: string;
let realtime: ReturnType<typeof attachRealtime>;
let chat: ReturnType<typeof createMemoryChatStore>;
let users: ReturnType<typeof createMemoryUserStore>;
const sockets: Socket[] = [];

const open = (uid: string) => {
  const s = connect(url, { auth: { token: `good-${uid}` }, transports: ['websocket'], reconnection: false });
  sockets.push(s);
  return s;
};
const connected = (s: Socket) =>
  new Promise<Socket>((resolve, reject) => {
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
const join = (uid: string) => connected(open(uid));
const once = <T>(s: Socket, event: string) => new Promise<T>((resolve) => s.once(event, resolve));
const messageWith = (s: Socket, text: string) =>
  new Promise<ChatMessage>((resolve) => {
    const on = (m: ChatMessage) => {
      if (m.text !== text) return;
      s.off('chat:message', on);
      resolve(m);
    };
    s.on('chat:message', on);
  });
const send = (s: Socket, payload: unknown) =>
  new Promise<ChatAck>((resolve) => s.emit('chat:send', payload, resolve));
const read = (s: Socket, payload: unknown = {}) =>
  new Promise<{ ok: boolean; code?: string }>((resolve) => s.emit('chat:read', payload, resolve));

async function start(opts: { idleMs?: number; maxMs?: number } = {}) {
  server = createServer();
  realtime = attachRealtime(server, {
    verifier: fakeVerifier,
    projects: createMemoryProjectStore(),
    users,
    chat,
    origins: ['http://localhost:3000'],
    logger: pino({ level: 'silent' }),
    ...opts,
  });
  await new Promise<void>((r) => server.listen(0, r));
  url = `http://localhost:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  chat = createMemoryChatStore();
  users = createMemoryUserStore({
    alice: { role: 'user', email: 'alice@example.com' },
    bob: { role: 'user', email: 'bob@example.com' },
    root: { role: 'admin', email: 'root@example.com' },
    helper: { role: 'support', email: 'helper@example.com' },
  });
  await start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  sockets.splice(0).forEach((s) => s.close());
  await realtime.io.close();
});

describe('support chat over Socket.IO', () => {
  it('delivers a user message to staff live and stores it with the user email', async () => {
    const [alice, admin] = await Promise.all([join('alice'), join('root')]);
    const onAdmin = once<ChatMessage>(admin, 'chat:message');
    const onThread = once<ChatThread>(admin, 'chat:thread');

    const ack = await send(alice, { text: '  Hello, my render failed  ' });
    expect(ack).toMatchObject({ ok: true, message: { from: 'user', text: 'Hello, my render failed' } });
    expect(await onAdmin).toMatchObject({ threadUid: 'alice', from: 'user', text: 'Hello, my render failed' });
    expect(await onThread).toMatchObject({ uid: 'alice', email: 'alice@example.com', unreadForStaff: 1 });
    expect(await chat.messages('alice')).toHaveLength(1);
  });

  it('delivers a staff reply only to that user, on every one of their devices', async () => {
    const [laptop, phone, bob, admin] = await Promise.all([
      join('alice'),
      join('alice'),
      join('bob'),
      join('root'),
    ]);
    const phoneSawHi = messageWith(phone, 'Hi');
    await send(laptop, { text: 'Hi' });
    await phoneSawHi; // the user's own message also reaches their other devices
    const seenByBob: unknown[] = [];
    bob.on('chat:message', (m) => seenByBob.push(m));
    const got = Promise.all([
      messageWith(laptop, 'How can I help?'),
      messageWith(phone, 'How can I help?'),
    ]);

    const ack = await send(admin, { text: 'How can I help?', toUid: 'alice' });
    expect(ack).toMatchObject({ ok: true, message: { from: 'staff', threadUid: 'alice', senderEmail: 'root@example.com' } });
    const [a, b] = await got;
    expect(a.text).toBe('How can I help?');
    expect(b.text).toBe('How can I help?');
    await new Promise((r) => setTimeout(r, 50));
    expect(seenByBob).toHaveLength(0);
    expect(await chat.thread('alice')).toMatchObject({ lastSender: 'staff', unreadForStaff: 0, unreadForUser: 1 });
  });

  it('lets support accounts answer as staff too', async () => {
    const [alice, helper] = await Promise.all([join('alice'), join('helper')]);
    const got = once<ChatMessage>(alice, 'chat:message');
    expect((await send(helper, { text: 'Support here', toUid: 'alice' })).ok).toBe(true);
    expect(await got).toMatchObject({ from: 'staff', senderUid: 'helper' });
  });

  it('never lets a regular user write into someone else’s conversation', async () => {
    const [alice, bob] = await Promise.all([join('alice'), join('bob')]);
    const seenByBob: unknown[] = [];
    bob.on('chat:message', (m) => seenByBob.push(m));
    const ack = await send(alice, { text: 'sneaky', toUid: 'bob' });
    // toUid is ignored for users: the message lands in alice's own thread.
    expect(ack).toMatchObject({ ok: true, message: { threadUid: 'alice', from: 'user' } });
    expect(await chat.messages('bob')).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(seenByBob).toHaveLength(0);
  });

  it('does not broadcast user messages to other users', async () => {
    const [alice, bob] = await Promise.all([join('alice'), join('bob')]);
    const seenByBob: unknown[] = [];
    bob.on('chat:message', (m) => seenByBob.push(m));
    bob.on('chat:thread', (m) => seenByBob.push(m));
    await send(alice, { text: 'private' });
    await new Promise((r) => setTimeout(r, 50));
    expect(seenByBob).toHaveLength(0);
  });

  it('rejects empty, oversized and unknown-recipient messages', async () => {
    const [alice, admin] = await Promise.all([join('alice'), join('root')]);
    expect(await send(alice, { text: '   ' })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(await send(alice, { text: 'x'.repeat(1001) })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(await send(alice, 'not an object')).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(await send(admin, { text: 'hi', toUid: 'nobody' })).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(chat.all.size).toBe(0);
  });

  it('limits how many messages one socket can send per minute', async () => {
    const alice = await join('alice');
    const acks: ChatAck[] = [];
    for (let i = 0; i < 22; i++) {
      acks.push(await send(alice, { text: `m${i}` }));
      if (i % 8 === 7) await new Promise((r) => setTimeout(r, 1000)); // stay under the per-second cap
    }
    expect(acks.filter((a) => a.ok)).toHaveLength(20);
    expect(acks.at(-1)).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
  }, 10_000);

  it('marks a conversation read for the side that opened it', async () => {
    const [alice, admin] = await Promise.all([join('alice'), join('root')]);
    await send(alice, { text: 'one' });
    await send(alice, { text: 'two' });
    expect((await chat.thread('alice'))?.unreadForStaff).toBe(2);
    const update = once<ChatThread>(alice, 'chat:thread');
    expect(await read(admin, { threadUid: 'alice' })).toEqual({ ok: true });
    expect(await update).toMatchObject({ uid: 'alice', unreadForStaff: 0 });

    await send(admin, { text: 'reply', toUid: 'alice' });
    expect((await chat.thread('alice'))?.unreadForUser).toBe(1);
    await read(alice, { threadUid: 'bob' }); // a user's threadUid is ignored
    expect((await chat.thread('alice'))?.unreadForUser).toBe(0);
  });

  it('stops treating a demoted account as staff', async () => {
    const [alice, admin] = await Promise.all([join('alice'), join('root')]);
    users.all.set('root', { role: 'user', email: 'root@example.com' });
    const ack = await send(admin, { text: 'still admin?', toUid: 'alice' });
    // Treated as a user message in root's own thread; nothing reaches alice.
    expect(ack).toMatchObject({ ok: true, message: { threadUid: 'root', from: 'user' } });
    expect(await chat.messages('alice')).toHaveLength(0);
    const seen: unknown[] = [];
    admin.on('chat:message', (m) => seen.push(m));
    await send(alice, { text: 'hello?' });
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toHaveLength(0); // removed from the staff room
  });

  it('stops delivering to a demoted staff socket that only listens', async () => {
    const [alice, admin] = await Promise.all([join('alice'), join('root')]);
    const seen: ChatMessage[] = [];
    admin.on('chat:message', (m: ChatMessage) => seen.push(m));
    await send(alice, { text: 'before' });
    await vi.waitFor(() => expect(seen.map((m) => m.text)).toEqual(['before']));

    users.all.set('root', { role: 'user', email: 'root@example.com' }); // demoted; the socket sends nothing
    const threads: ChatThread[] = [];
    admin.on('chat:thread', (t: ChatThread) => threads.push(t));
    await send(alice, { text: 'after demotion' });
    await new Promise((r) => setTimeout(r, 100));
    expect(seen.map((m) => m.text)).toEqual(['before']);
    expect(threads).toHaveLength(0);
    expect(admin.connected).toBe(true); // still a valid user account, just no longer staff
  });

  it('disconnects a suspended staff socket instead of delivering to it', async () => {
    const [alice, admin] = await Promise.all([join('alice'), join('root')]);
    const seen: unknown[] = [];
    admin.on('chat:message', (m) => seen.push(m));
    users.all.set('root', { role: 'admin', email: 'root@example.com', suspendedUntil: Date.now() + 60_000 });
    const gone = new Promise((r) => admin.once('disconnect', r));
    await send(alice, { text: 'secret' });
    await gone;
    expect(seen).toHaveLength(0);
  });

  it('still delivers to staff who keep their role', async () => {
    const [alice, admin, helper] = await Promise.all([join('alice'), join('root'), join('helper')]);
    const got = Promise.all([messageWith(admin, 'hello staff'), messageWith(helper, 'hello staff')]);
    await send(alice, { text: 'hello staff' });
    await got;
  });

  it('disconnects a suspended account that tries to chat', async () => {
    const alice = await join('alice');
    users.all.set('alice', { role: 'user', suspendedUntil: Date.now() + 60_000 });
    const gone = new Promise((r) => alice.once('disconnect', r));
    expect(await send(alice, { text: 'hi' })).toEqual({ ok: false, code: 'ACCOUNT_SUSPENDED' });
    await gone;
    expect(chat.all.size).toBe(0);
  });

  it('chat:active keeps a visible chat page connected past the idle limit', async () => {
    await realtime.io.close();
    await start({ idleMs: 150, maxMs: 5000 });
    const alice = await join('alice');
    const beat = setInterval(() => alice.emit('chat:active'), 50);
    await new Promise((r) => setTimeout(r, 400));
    clearInterval(beat);
    expect(alice.connected).toBe(true);
    const expired = once<{ reason: string }>(alice, 'session:expired');
    expect(await expired).toEqual({ reason: 'idle' });
  });
});

describe('support chat history over REST', () => {
  function app() {
    return createApp({
      env: loadEnv({ NODE_ENV: 'test' }),
      users,
      usage: createMemoryUsageStore(),
      projects: createMemoryProjectStore(),
      verifier: fakeVerifier,
      script: { generateScript: vi.fn() },
      chat,
    });
  }
  const as = (uid: string) => ({ Authorization: `Bearer good-${uid}` });

  async function seed() {
    await chat.append({ threadUid: 'alice', from: 'user', senderUid: 'alice', senderEmail: 'alice@example.com', text: 'help', userEmail: 'alice@example.com' });
    await chat.append({ threadUid: 'alice', from: 'staff', senderUid: 'root', senderEmail: 'root@example.com', text: 'sure' });
    await chat.append({ threadUid: 'bob', from: 'user', senderUid: 'bob', senderEmail: 'bob@example.com', text: 'bob here', userEmail: 'bob@example.com' });
  }

  it('returns only the signed-in user’s own conversation', async () => {
    await seed();
    const res = await request(app()).get('/api/v1/support/messages').set(as('alice'));
    expect(res.status).toBe(200);
    expect(res.body.messages.map((m: ChatMessage) => m.text)).toEqual(['help', 'sure']);
    expect(res.body.thread).toMatchObject({ uid: 'alice', email: 'alice@example.com' });
    const empty = await request(app()).get('/api/v1/support/messages').set(as('helper'));
    expect(empty.body).toEqual({ thread: null, messages: [] });
  });

  it('requires sign-in', async () => {
    expect((await request(app()).get('/api/v1/support/messages')).status).toBe(401);
  });

  it('lists conversations by email for staff, newest first, and opens one', async () => {
    await seed();
    const list = await request(app()).get('/api/v1/admin/support/threads').set(as('helper'));
    expect(list.status).toBe(200);
    expect(list.body.threads.map((t: ChatThread) => t.email)).toEqual(['bob@example.com', 'alice@example.com']);
    const one = await request(app()).get('/api/v1/admin/support/threads/alice/messages').set(as('root'));
    expect(one.body.messages).toHaveLength(2);
  });

  it('keeps the console list away from regular users', async () => {
    await seed();
    expect((await request(app()).get('/api/v1/admin/support/threads').set(as('alice'))).status).toBe(403);
    expect((await request(app()).get('/api/v1/admin/support/threads/bob/messages').set(as('alice'))).status).toBe(403);
  });
});
