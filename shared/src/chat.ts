import { z } from 'zod';

export const CHAT_MESSAGE_MAX_CHARS = 1000;
export const CHAT_HISTORY_LIMIT = 200;

/** 'user' wrote it from the studio; 'staff' is a support or admin account answering from the console. */
export type ChatSender = 'user' | 'staff';

export interface ChatMessage {
  id: string;
  /** The user's uid: one conversation per user account. */
  threadUid: string;
  from: ChatSender;
  senderUid: string;
  senderEmail: string | null;
  text: string;
  createdAt: number;
}

/** supportThreads/{uid}: the summary row the console lists. */
export interface ChatThread {
  uid: string;
  email: string | null;
  lastMessage: string;
  lastSender: ChatSender;
  lastMessageAt: number;
  unreadForStaff: number;
  unreadForUser: number;
}

const text = z
  .string()
  .trim()
  .min(1, 'Write a message first.')
  .max(CHAT_MESSAGE_MAX_CHARS, `Messages are limited to ${CHAT_MESSAGE_MAX_CHARS} characters.`);
const uid = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => !value.includes('/') && value !== '.' && value !== '..');

/** Client -> server over Socket.IO ("chat:send"). Staff must name the user; a user's toUid is ignored. */
export const chatSendSchema = z.object({ text, toUid: uid.optional() });
export type ChatSendInput = z.infer<typeof chatSendSchema>;

/** Client -> server over Socket.IO ("chat:read"). Staff name the thread; a user marks their own. */
export const chatReadSchema = z.object({ threadUid: uid.optional() });

export const chatThreadUidSchema = uid;

export type ChatAck =
  | { ok: true; message: ChatMessage }
  | { ok: false; code: string; error?: string };
