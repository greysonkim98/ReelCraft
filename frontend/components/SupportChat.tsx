'use client';
import {
  CHAT_MESSAGE_MAX_CHARS,
  type ChatMessage,
  type ChatThread,
} from '@reelcraft/shared';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { getSupportMessages, getSupportThreadMessages, getSupportThreads } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import {
  createChatConnection,
  mergeMessages,
  type ChatConnection,
  type ChatStatus,
} from '@/lib/chat';
import { Icon } from './ui/Icon';

const STATUS_LABEL: Record<ChatStatus, string> = {
  connecting: 'Connecting…',
  online: 'Live',
  paused: 'Paused while this tab is hidden',
  offline: 'Offline. Retrying…',
};

const time = (ms: number) =>
  new Date(ms).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

/**
 * Opens one Socket.IO connection for the page and closes it on unmount. Handlers are read through a
 * ref so the connection is not rebuilt when the page re-renders.
 */
function useChatConnection(handlers: {
  onMessage: (m: ChatMessage) => void;
  onThread?: (t: ChatThread) => void;
  onConnected?: () => void;
}) {
  const { user, getToken } = useAuth();
  const [status, setStatus] = useState<ChatStatus>('connecting');
  const ref = useRef(handlers);
  ref.current = handlers;
  const connection = useRef<ChatConnection | null>(null);
  useEffect(() => {
    if (!user) return;
    const chat = createChatConnection({
      getToken,
      onMessage: (m) => ref.current.onMessage(m),
      onThread: (t) => ref.current.onThread?.(t),
      onConnected: () => ref.current.onConnected?.(),
      onStatus: setStatus,
    });
    connection.current = chat;
    chat.start();
    return () => {
      chat.close();
      connection.current = null;
    };
  }, [user, getToken]);
  return { status, connection };
}

function StatusBadge({ status }: { status: ChatStatus }) {
  return (
    <span className={`chat-status is-${status}`} role="status">
      <span aria-hidden="true" /> {STATUS_LABEL[status]}
    </span>
  );
}

function MessageList({
  messages,
  mine,
  label,
  empty,
}: {
  messages: ChatMessage[];
  mine: (m: ChatMessage) => boolean;
  label: (m: ChatMessage) => string;
  empty: string;
}) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [messages]);
  return (
    <div className="chat-messages" aria-live="polite" aria-label="Messages">
      {messages.length === 0 && <p className="chat-empty">{empty}</p>}
      {messages.map((m) => (
        <div key={m.id} className={`chat-bubble-row ${mine(m) ? 'mine' : 'theirs'}`}>
          <div className="chat-bubble">
            <p>{m.text}</p>
            <span>
              {label(m)} · {time(m.createdAt)}
            </span>
          </div>
        </div>
      ))}
      <div ref={end} />
    </div>
  );
}

function Composer({
  onSend,
  disabled,
  placeholder,
}: {
  onSend: (text: string) => Promise<string | null>;
  disabled?: boolean;
  placeholder: string;
}) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const value = text.trim();
    if (!value || sending) return;
    setSending(true);
    setError('');
    const failure = await onSend(value);
    setSending(false);
    if (failure) setError(failure);
    else setText('');
  };
  return (
    <form className="chat-composer" onSubmit={(e) => void submit(e)}>
      {error && (
        <p className="chat-error" role="alert">
          {error}
        </p>
      )}
      <div>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
          maxLength={CHAT_MESSAGE_MAX_CHARS}
          rows={2}
          placeholder={placeholder}
          aria-label="Message"
          disabled={disabled}
        />
        <button
          type="submit"
          className="button primary"
          disabled={disabled || sending || !text.trim()}
          aria-label="Send message"
        >
          <Icon name="send" size={17} />
        </button>
      </div>
      <span className="chat-hint">Enter to send · Shift+Enter for a new line</span>
    </form>
  );
}

/** Studio side: the signed-in user talks to the ReelCraft team. */
export function UserSupportChat() {
  const { user, getToken, loading } = useAuth();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await getSupportMessages(await getToken());
      setMessages((current) => mergeMessages(current, res.messages));
      setError('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoaded(true);
    }
  }, [getToken]);

  const { status, connection } = useChatConnection({
    onMessage: (m) => {
      if (m.threadUid !== user?.uid) return;
      setMessages((current) => mergeMessages(current, [m]));
      if (m.from === 'staff') connection.current?.markRead();
    },
    onConnected: () => {
      void load();
      connection.current?.markRead();
    },
  });

  useEffect(() => {
    if (user) void load();
  }, [user, load]);

  const send = async (text: string) => {
    const ack = (await connection.current?.send(text)) ?? { ok: false as const, code: 'OFFLINE' };
    if (ack.ok) {
      setMessages((current) => mergeMessages(current, [ack.message]));
      return null;
    }
    return ack.error ?? 'The message could not be sent.';
  };

  if (!loading && !user)
    return (
      <div className="empty-state">
        <Icon name="chat" />
        <h2>Sign in to chat with us</h2>
        <p>Support chat is available for signed-in creators.</p>
        <a href="/login" className="button primary">
          Sign in
        </a>
      </div>
    );

  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">WE&apos;RE HERE TO HELP</span>
          <h1>
            Support chat<span className="mint">.</span>
          </h1>
          <p>Ask the ReelCraft team anything. Replies appear here as soon as they are sent.</p>
        </div>
        <StatusBadge status={status} />
      </div>
      {error && (
        <div className="notice error" role="alert">
          {error}{' '}
          <button className="text-link" onClick={() => void load()}>
            Try again
          </button>
        </div>
      )}
      <section className="panel chat-panel">
        <MessageList
          messages={messages}
          mine={(m) => m.from === 'user'}
          label={(m) => (m.from === 'user' ? 'You' : 'ReelCraft support')}
          empty={loaded ? 'No messages yet. Say hello and tell us what you need.' : 'Loading…'}
        />
        <Composer onSend={send} placeholder="Write a message to the ReelCraft team" />
      </section>
    </>
  );
}

/** Console side: every user's conversation, listed by email. */
export function AdminSupportChat() {
  const { user, getToken } = useAuth();
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selected;

  const loadThreads = useCallback(async () => {
    try {
      const res = await getSupportThreads(await getToken());
      setThreads(res.threads);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoaded(true);
    }
  }, [getToken]);

  const loadMessages = useCallback(
    async (uid: string) => {
      try {
        const res = await getSupportThreadMessages(await getToken(), uid);
        if (selectedRef.current === uid) setMessages(res.messages);
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [getToken],
  );

  const upsert = (thread: ChatThread) =>
    setThreads((current) =>
      [thread, ...current.filter((t) => t.uid !== thread.uid)].sort(
        (a, b) => b.lastMessageAt - a.lastMessageAt,
      ),
    );

  const { status, connection } = useChatConnection({
    onMessage: (m) => {
      if (m.threadUid !== selectedRef.current) return;
      setMessages((current) => mergeMessages(current, [m]));
      if (m.from === 'user' && document.visibilityState === 'visible')
        connection.current?.markRead(m.threadUid);
    },
    onThread: upsert,
    onConnected: () => {
      void loadThreads();
      if (selectedRef.current) void loadMessages(selectedRef.current);
    },
  });

  useEffect(() => {
    if (user) void loadThreads();
  }, [user, loadThreads]);

  const open = (uid: string) => {
    setSelected(uid);
    setMessages([]);
    selectedRef.current = uid;
    void loadMessages(uid);
    connection.current?.markRead(uid);
    setThreads((current) => current.map((t) => (t.uid === uid ? { ...t, unreadForStaff: 0 } : t)));
  };

  const send = async (text: string) => {
    if (!selected) return 'Choose a conversation first.';
    const ack = (await connection.current?.send(text, selected)) ?? {
      ok: false as const,
      code: 'OFFLINE',
    };
    if (ack.ok) {
      if (ack.message.threadUid === selectedRef.current)
        setMessages((current) => mergeMessages(current, [ack.message]));
      return null;
    }
    return ack.error ?? 'The message could not be sent.';
  };

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    return term ? threads.filter((t) => (t.email ?? t.uid).toLowerCase().includes(term)) : threads;
  }, [threads, search]);
  const current = threads.find((t) => t.uid === selected) ?? null;
  const unread = threads.reduce((sum, t) => sum + (t.unreadForStaff > 0 ? 1 : 0), 0);

  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">SUPPORT</span>
          <h1>
            User chats<span className="mint">.</span>
          </h1>
          <p>
            Every conversation users started from their studio.{' '}
            {unread > 0 ? `${unread} waiting for a reply.` : 'All caught up.'}
          </p>
        </div>
        <StatusBadge status={status} />
      </div>
      {error && (
        <div className="notice error" role="alert">
          {error}{' '}
          <button className="text-link" onClick={() => void loadThreads()}>
            Try again
          </button>
        </div>
      )}
      <div className={`chat-console ${selected ? 'has-selection' : ''}`}>
        <aside className="panel chat-threads" aria-label="Conversations">
          <label className="chat-search">
            <Icon name="search" size={16} />
            <input
              type="search"
              placeholder="Search by email"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search conversations by email"
            />
          </label>
          {visible.length === 0 && (
            <p className="chat-empty">
              {!loaded ? 'Loading…' : search ? 'No conversation matches.' : 'No conversations yet.'}
            </p>
          )}
          <ul>
            {visible.map((t) => (
              <li key={t.uid}>
                <button
                  type="button"
                  className={`chat-thread ${t.uid === selected ? 'active' : ''}`}
                  aria-current={t.uid === selected ? 'true' : undefined}
                  onClick={() => open(t.uid)}
                >
                  <span className="avatar">{(t.email ?? '?').slice(0, 1).toUpperCase()}</span>
                  <span className="chat-thread-body">
                    <strong>{t.email ?? `Account ${t.uid.slice(0, 8)}`}</strong>
                    <span>
                      {t.lastSender === 'staff' ? 'You: ' : ''}
                      {t.lastMessage}
                    </span>
                  </span>
                  <span className="chat-thread-meta">
                    <time>{time(t.lastMessageAt)}</time>
                    {t.unreadForStaff > 0 && (
                      <span className="chat-unread" aria-label={`${t.unreadForStaff} unread`}>
                        {t.unreadForStaff}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </aside>
        <section className="panel chat-panel" aria-label="Conversation">
          {selected ? (
            <>
              <div className="chat-panel-heading">
                <button
                  type="button"
                  className="icon-button mobile-only"
                  aria-label="Back to conversations"
                  onClick={() => setSelected(null)}
                >
                  <Icon name="arrow" size={17} style={{ transform: 'rotate(180deg)' }} />
                </button>
                <div>
                  <strong>{current?.email ?? selected}</strong>
                  <span>Replies go only to this account.</span>
                </div>
              </div>
              <MessageList
                messages={messages}
                mine={(m) => m.from === 'staff'}
                label={(m) =>
                  m.from === 'user'
                    ? (current?.email ?? 'User')
                    : m.senderUid === user?.uid
                      ? 'You'
                      : (m.senderEmail ?? 'Support')
                }
                empty="Loading…"
              />
              <Composer onSend={send} placeholder={`Reply to ${current?.email ?? 'this user'}`} />
            </>
          ) : (
            <div className="chat-placeholder">
              <Icon name="chat" size={28} />
              <p>Choose a conversation to read it and reply.</p>
            </div>
          )}
        </section>
      </div>
    </>
  );
}
