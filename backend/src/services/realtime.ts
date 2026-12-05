import type { Server as HttpServer } from 'node:http';
import {
  chatReadSchema,
  chatSendSchema,
  progressEventSchema,
  type ChatAck,
  type ChatThread,
  type Role,
} from '@reelcraft/shared';
import { Server, type Socket } from 'socket.io';
import type { Logger } from 'pino';
import type { ProjectStore } from './projects';
import { type AuthUser, type TokenVerifier } from './auth';
import { assertActiveUser, type UserStore } from './users';
import type { ChatStore } from './chat';
import { AppError } from '../lib/errors';

export interface Notifier {
  /** Push an event to every connected device of one user. */
  notify(uid: string, event: string, payload: unknown): void;
}

export const noopNotifier: Notifier = { notify() {} };

export interface RealtimeDeps {
  verifier: TokenVerifier;
  projects: ProjectStore;
  users?: UserStore;
  /** Support chat. Without it the chat events answer UNAVAILABLE. */
  chat?: ChatStore;
  origins: string[];
  logger: Logger;
  /** Disconnect a socket that sent no progress or chat event for this long. */
  idleMs?: number;
  /** Disconnect every socket after this long, active or not. */
  maxMs?: number;
  /** Refuse new connections beyond this many at once. */
  maxConnections?: number;
}

export const SOCKET_IDLE_MS = 120_000;
export const SOCKET_MAX_MS = 15 * 60_000;
export const SOCKET_MAX_CONNECTIONS = 50;

const room = (uid: string) => `u:${uid}`;
/** Support and admin accounts that have the console's chat open. */
const STAFF_ROOM = 'staff';
const STAFF_ROLES: readonly Role[] = ['support', 'admin'];
/** Events per socket per second. Anything above this is dropped. */
const MAX_EVENTS_PER_SECOND = 10;
/** Chat messages per socket per minute. Each one costs two Firestore writes. */
const MAX_CHAT_MESSAGES_PER_MINUTE = 20;

type Ack<T> = ((res: T) => void) | undefined;
const ackOf = <T>(value: unknown): Ack<T> =>
  typeof value === 'function' ? (value as (res: T) => void) : undefined;

/**
 * Socket.IO carries live progress and the support chat. Firestore stores render state for recovery
 * after a restart (a stage is written only when it changes) and every chat message.
 *
 * Cloud Run must run with max instances = 1 (rooms live in process memory) and clients must
 * reconnect after a cold start.
 *
 * COST GUARD: Cloud Run bills an instance for as long as any WebSocket is open, even when nothing
 * is sent. Every socket is closed after a short idle time and after a hard maximum lifetime, and the
 * number of simultaneous sockets is capped. Chat pages send a heartbeat only while they are visible
 * and drop the socket when hidden, so a forgotten background tab does not keep the instance alive.
 */
export function attachRealtime(
  httpServer: HttpServer,
  deps: RealtimeDeps,
): Notifier & { io: Server } {
  const maxConnections = deps.maxConnections ?? SOCKET_MAX_CONNECTIONS;
  const io = new Server(httpServer, {
    cors: { origin: deps.origins, credentials: true },
    maxHttpBufferSize: 10_000,
    allowRequest: (req, callback) => {
      const origin = req.headers.origin;
      // Native clients do not send Origin; every client must still authenticate.
      callback(null, (!origin || deps.origins.includes(origin)) && io.engine.clientsCount < maxConnections);
    },
  });

  const idleMs = deps.idleMs ?? SOCKET_IDLE_MS;
  const maxMs = deps.maxMs ?? SOCKET_MAX_MS;

  /** The stored role, or 'user' when there is no profile store (least privilege). */
  const roleOf = async (uid: string): Promise<Role> => {
    if (!deps.users) return 'user';
    const record = await deps.users.get(uid);
    assertActiveUser(record);
    return record?.role ?? 'user';
  };

  io.use(async (socket, next) => {
    if (io.engine.clientsCount > maxConnections) return next(new Error('SERVER_BUSY'));
    const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
    if (typeof token !== 'string' || token === '' || token.length > 8192) return next(new Error('UNAUTHENTICATED'));
    try {
      const user = await deps.verifier.verify(token);
      socket.data.user = user;
      socket.data.role = await roleOf(user.uid);
      next();
    } catch {
      next(new Error('UNAUTHENTICATED'));
    }
  });

  /**
   * Delivers to the staff room, re-checking every recipient's stored role first: a socket keeps its
   * room membership until it sends something, so a role removed (or an account suspended) while a
   * console sits open would otherwise keep receiving other users' messages. Demoted sockets leave the
   * room; restricted accounts are disconnected. If the profile cannot be read, nothing is sent
   * (fail closed).
   */
  const emitToStaff = async (event: string, payload: unknown) => {
    const sockets = await io.in(STAFF_ROOM).fetchSockets();
    const roles = new Map<string, Promise<Role | 'restricted' | 'unknown'>>();
    const current = (uid: string) => {
      let role = roles.get(uid);
      if (!role) {
        role = roleOf(uid).catch((err: unknown) =>
          err instanceof AppError && ['ACCOUNT_SUSPENDED', 'ACCOUNT_DELETED'].includes(err.code)
            ? ('restricted' as const)
            : ('unknown' as const),
        );
        roles.set(uid, role);
      }
      return role;
    };
    await Promise.all(
      sockets.map(async (s) => {
        const role = await current((s.data.user as AuthUser).uid);
        if (role === 'restricted') return s.disconnect(true);
        if (role === 'unknown') return;
        if (!STAFF_ROLES.includes(role)) {
          s.data.role = role;
          return s.leave(STAFF_ROOM);
        }
        s.emit(event, payload);
      }),
    );
  };

  /** The conversation's own user (all devices) plus every current staff member. */
  const deliver = async (threadUid: string, event: string, payload: unknown) => {
    // A staff member's own conversation would reach their socket twice; the client dedupes by id.
    io.to(room(threadUid)).emit(event, payload);
    await emitToStaff(event, payload);
  };
  const sendThread = (thread: ChatThread) => deliver(thread.uid, 'chat:thread', thread);

  io.on('connection', (socket: Socket) => {
    const user = socket.data.user as AuthUser;
    void socket.join(room(user.uid));
    if (STAFF_ROLES.includes(socket.data.role as Role)) void socket.join(STAFF_ROOM);
    const lastStage = new Map<string, string>();
    let windowStart = Date.now();
    let eventsInWindow = 0;
    let chatWindowStart = Date.now();
    let chatInWindow = 0;
    let inFlight = false;

    const close = (reason: 'idle' | 'max') => {
      socket.emit('session:expired', { reason });
      socket.disconnect(true);
    };
    let idleTimer = setTimeout(() => close('idle'), idleMs);
    const maxTimer = setTimeout(() => close('max'), maxMs);
    const touch = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => close('idle'), idleMs);
    };
    socket.on('disconnect', () => {
      clearTimeout(idleTimer);
      clearTimeout(maxTimer);
    });

    /** False when this socket sent more than MAX_EVENTS_PER_SECOND events in the current second. */
    const allowEvent = () => {
      const now = Date.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        eventsInWindow = 0;
      }
      return ++eventsInWindow <= MAX_EVENTS_PER_SECOND;
    };

    /**
     * Re-checks the token (it may have been revoked) and the account (it may have been suspended)
     * before any write, and returns the current role. A failure ends the socket.
     */
    const recheck = async (): Promise<Role> => {
      try {
        await deps.verifier.verify(socket.handshake.auth.token as string);
      } catch {
        throw new AppError(401, 'UNAUTHENTICATED', 'Sign in again.');
      }
      const role = await roleOf(user.uid);
      socket.data.role = role;
      // Follow role changes both ways: removed staff leave the room, restored staff rejoin it.
      if (STAFF_ROLES.includes(role)) void socket.join(STAFF_ROOM);
      else void socket.leave(STAFF_ROOM);
      return role;
    };

    /** Answers a failed event. Account problems end the socket; anything else is logged. */
    const fail = (err: unknown, ack: Ack<{ ok: false; code: string }>, what: string) => {
      if (
        err instanceof AppError &&
        ['UNAUTHENTICATED', 'ACCOUNT_SUSPENDED', 'ACCOUNT_DELETED'].includes(err.code)
      ) {
        ack?.({ ok: false, code: err.code });
        socket.disconnect(true);
        return;
      }
      if (err instanceof AppError) return ack?.({ ok: false, code: err.code });
      deps.logger.error({ err }, `${what} failed`);
      ack?.({ ok: false, code: 'INTERNAL' });
    };

    socket.on('project:progress', async (payload: unknown, rawAck?: unknown) => {
      const ack = ackOf<{ ok: boolean; code?: string }>(rawAck);
      if (!allowEvent()) return ack?.({ ok: false, code: 'RATE_LIMITED' });

      const parsed = progressEventSchema.safeParse(payload);
      if (!parsed.success) return ack?.({ ok: false, code: 'VALIDATION_ERROR' });
      const ev = parsed.data;
      if (inFlight) return ack?.({ ok: false, code: 'RATE_LIMITED' });
      inFlight = true;
      try {
        await recheck();
        const project = await deps.projects.get(ev.projectId);
        if (!project || project.uid !== user.uid) return ack?.({ ok: false, code: 'NOT_FOUND' });
        if (!socket.connected) return;
        touch();
        if (lastStage.get(ev.projectId) !== ev.stage) {
          await deps.projects.setStage(ev.projectId, ev.stage, ev.percent, ev.message);
          lastStage.set(ev.projectId, ev.stage);
        }
        socket.to(room(user.uid)).emit('project:progress', ev);
        ack?.({ ok: true });
      } catch (err) {
        fail(err, ack, 'progress event');
      } finally {
        inFlight = false;
      }
    });

    // ---------- support chat ----------

    /** A visible chat page says it is still there. Keeps the socket up to its hard maximum. */
    socket.on('chat:active', () => {
      if (allowEvent()) touch();
    });

    socket.on('chat:send', async (payload: unknown, rawAck?: unknown) => {
      const ack = ackOf<ChatAck>(rawAck);
      if (!allowEvent()) return ack?.({ ok: false, code: 'RATE_LIMITED' });
      const now = Date.now();
      if (now - chatWindowStart >= 60_000) {
        chatWindowStart = now;
        chatInWindow = 0;
      }
      if (++chatInWindow > MAX_CHAT_MESSAGES_PER_MINUTE)
        return ack?.({ ok: false, code: 'RATE_LIMITED', error: 'You are sending messages too quickly.' });
      if (!deps.chat) return ack?.({ ok: false, code: 'UNAVAILABLE' });
      const parsed = chatSendSchema.safeParse(payload);
      if (!parsed.success)
        return ack?.({ ok: false, code: 'VALIDATION_ERROR', error: parsed.error.issues[0]?.message });
      try {
        const role = await recheck();
        const asStaff = STAFF_ROLES.includes(role) && !!parsed.data.toUid;
        const threadUid = asStaff ? parsed.data.toUid! : user.uid;
        let userEmail: string | null | undefined;
        if (asStaff) {
          // Staff may only write to an account that exists; its email labels a new conversation.
          const target = deps.users ? await deps.users.get(threadUid) : null;
          if (deps.users && !target) return ack?.({ ok: false, code: 'NOT_FOUND' });
          userEmail = target?.email;
        } else {
          userEmail = user.email ?? (deps.users ? (await deps.users.get(user.uid))?.email : undefined);
        }
        if (!socket.connected) return;
        touch();
        const { message, thread } = await deps.chat.append({
          threadUid,
          from: asStaff ? 'staff' : 'user',
          senderUid: user.uid,
          senderEmail: user.email ?? null,
          text: parsed.data.text,
          userEmail,
        });
        await deliver(threadUid, 'chat:message', message);
        await sendThread(thread);
        ack?.({ ok: true, message });
      } catch (err) {
        fail(err, ack, 'chat message');
      }
    });

    socket.on('chat:read', async (payload: unknown, rawAck?: unknown) => {
      const ack = ackOf<{ ok: boolean; code?: string }>(rawAck);
      if (!allowEvent()) return ack?.({ ok: false, code: 'RATE_LIMITED' });
      if (!deps.chat) return ack?.({ ok: false, code: 'UNAVAILABLE' });
      const parsed = chatReadSchema.safeParse(payload ?? {});
      if (!parsed.success) return ack?.({ ok: false, code: 'VALIDATION_ERROR' });
      try {
        const role = await recheck();
        const asStaff = STAFF_ROLES.includes(role) && !!parsed.data.threadUid;
        const threadUid = asStaff ? parsed.data.threadUid! : user.uid;
        touch();
        const thread = await deps.chat.markRead(threadUid, asStaff ? 'staff' : 'user');
        if (thread) await sendThread(thread);
        ack?.({ ok: true });
      } catch (err) {
        fail(err, ack, 'chat read');
      }
    });
  });

  return {
    io,
    notify(uid, event, payload) {
      io.to(room(uid)).emit(event, payload);
    },
  };
}
