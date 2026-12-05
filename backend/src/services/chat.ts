import { randomUUID } from 'node:crypto';
import {
  CHAT_HISTORY_LIMIT,
  type ChatMessage,
  type ChatSender,
  type ChatThread,
} from '@reelcraft/shared';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { getFirebaseApp } from '../lib/firebase';

export interface NewChatMessage {
  threadUid: string;
  from: ChatSender;
  senderUid: string;
  senderEmail: string | null;
  text: string;
  /** The user's email, kept on the thread so the console can list conversations by email. */
  userEmail?: string | null;
}

/**
 * Support conversations: supportThreads/{uid} holds one summary per user and
 * supportThreads/{uid}/messages/{id} holds the messages. Only the server writes.
 */
export interface ChatStore {
  append(input: NewChatMessage): Promise<{ message: ChatMessage; thread: ChatThread }>;
  /** Oldest first, the newest `limit` messages. */
  messages(threadUid: string, limit?: number): Promise<ChatMessage[]>;
  thread(threadUid: string): Promise<ChatThread | null>;
  /** Most recent conversation first. */
  threads(limit?: number): Promise<ChatThread[]>;
  /** The given side has read everything; returns the updated summary, or null if there is none. */
  markRead(threadUid: string, reader: ChatSender): Promise<ChatThread | null>;
}

const messageId = (now: number) => `${now.toString().padStart(13, '0')}_${randomUUID()}`;

function nextThread(before: ChatThread | null, msg: ChatMessage, userEmail?: string | null): ChatThread {
  return {
    uid: msg.threadUid,
    email: userEmail ?? before?.email ?? null,
    lastMessage: msg.text,
    lastSender: msg.from,
    lastMessageAt: msg.createdAt,
    unreadForStaff: msg.from === 'user' ? (before?.unreadForStaff ?? 0) + 1 : 0,
    unreadForUser: msg.from === 'staff' ? (before?.unreadForUser ?? 0) + 1 : 0,
  };
}

const cleared = (thread: ChatThread, reader: ChatSender): ChatThread =>
  reader === 'staff' ? { ...thread, unreadForStaff: 0 } : { ...thread, unreadForUser: 0 };

export function createMemoryChatStore(): ChatStore & {
  all: Map<string, { thread: ChatThread; messages: ChatMessage[] }>;
} {
  const all = new Map<string, { thread: ChatThread; messages: ChatMessage[] }>();
  let last = 0;
  return {
    all,
    async append(input) {
      // Strictly increasing timestamps keep the order stable when two messages share a millisecond.
      const now = Math.max(Date.now(), last + 1);
      last = now;
      const message: ChatMessage = {
        id: messageId(now),
        threadUid: input.threadUid,
        from: input.from,
        senderUid: input.senderUid,
        senderEmail: input.senderEmail,
        text: input.text,
        createdAt: now,
      };
      const entry = all.get(input.threadUid);
      const thread = nextThread(entry?.thread ?? null, message, input.userEmail);
      all.set(input.threadUid, { thread, messages: [...(entry?.messages ?? []), message] });
      return { message, thread };
    },
    async messages(threadUid, limit = CHAT_HISTORY_LIMIT) {
      return (all.get(threadUid)?.messages ?? []).slice(-limit);
    },
    async thread(threadUid) {
      return all.get(threadUid)?.thread ?? null;
    },
    async threads(limit = 100) {
      return [...all.values()]
        .map((e) => e.thread)
        .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
        .slice(0, limit);
    },
    async markRead(threadUid, reader) {
      const entry = all.get(threadUid);
      if (!entry) return null;
      const thread = cleared(entry.thread, reader);
      all.set(threadUid, { ...entry, thread });
      return thread;
    },
  };
}

const millis = (value: unknown): number =>
  value instanceof Timestamp ? value.toMillis() : typeof value === 'number' ? value : 0;

function readThread(uid: string, data: FirebaseFirestore.DocumentData | undefined): ChatThread | null {
  if (!data) return null;
  return {
    uid,
    email: typeof data.email === 'string' ? data.email : null,
    lastMessage: typeof data.lastMessage === 'string' ? data.lastMessage : '',
    lastSender: data.lastSender === 'staff' ? 'staff' : 'user',
    lastMessageAt: millis(data.lastMessageAt),
    unreadForStaff: Number(data.unreadForStaff ?? 0),
    unreadForUser: Number(data.unreadForUser ?? 0),
  };
}

export function createFirestoreChatStore(projectId: string): ChatStore {
  const db = () => getFirestore(getFirebaseApp(projectId));
  const threadRef = (uid: string) => db().collection('supportThreads').doc(uid);
  return {
    async append(input) {
      const now = Date.now();
      const message: ChatMessage = {
        id: messageId(now),
        threadUid: input.threadUid,
        from: input.from,
        senderUid: input.senderUid,
        senderEmail: input.senderEmail,
        text: input.text,
        createdAt: now,
      };
      const ref = threadRef(input.threadUid);
      // One transaction: the message and the summary (with its unread counter) never disagree.
      const thread = await db().runTransaction(async (tx) => {
        const before = readThread(input.threadUid, (await tx.get(ref)).data());
        const after = nextThread(before, message, input.userEmail);
        const { id, ...stored } = message;
        tx.set(ref.collection('messages').doc(id), stored);
        tx.set(ref, { ...after, updatedAt: FieldValue.serverTimestamp() });
        return after;
      });
      return { message, thread };
    },
    async messages(threadUid, limit = CHAT_HISTORY_LIMIT) {
      const snap = await threadRef(threadUid)
        .collection('messages')
        .orderBy('createdAt', 'desc')
        .limit(limit)
        .get();
      return snap.docs
        .map((d) => ({ id: d.id, ...(d.data() as Omit<ChatMessage, 'id'>) }))
        .reverse();
    },
    async thread(threadUid) {
      return readThread(threadUid, (await threadRef(threadUid).get()).data());
    },
    async threads(limit = 100) {
      const snap = await db()
        .collection('supportThreads')
        .orderBy('lastMessageAt', 'desc')
        .limit(limit)
        .get();
      return snap.docs.flatMap((d) => readThread(d.id, d.data()) ?? []);
    },
    async markRead(threadUid, reader) {
      const ref = threadRef(threadUid);
      return db().runTransaction(async (tx) => {
        const before = readThread(threadUid, (await tx.get(ref)).data());
        if (!before) return null;
        const field = reader === 'staff' ? 'unreadForStaff' : 'unreadForUser';
        if (before[field] !== 0) tx.update(ref, { [field]: 0 });
        return cleared(before, reader);
      });
    },
  };
}
