// Runs only against the Firestore emulator:
//   firebase emulators:start --only firestore --project demo-reelcraft-chat
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npx vitest run test/chat.firestore.test.ts
import { randomUUID } from 'node:crypto';
import { getFirestore } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import { getFirebaseApp } from '../src/lib/firebase';
import { createFirestoreChatStore } from '../src/services/chat';

const PROJECT = 'demo-reelcraft-chat';
const emulator = !!process.env.FIRESTORE_EMULATOR_HOST;

describe.runIf(emulator)('Firestore chat store (emulator)', () => {
  const store = createFirestoreChatStore(PROJECT);
  const fresh = () => `t-${randomUUID()}`;

  it('stores messages and keeps the thread summary in step', async () => {
    const uid = fresh();
    const first = await store.append({ threadUid: uid, from: 'user', senderUid: uid, senderEmail: 'u@example.com', text: 'hello', userEmail: 'u@example.com' });
    expect(first.thread).toMatchObject({ uid, email: 'u@example.com', lastMessage: 'hello', lastSender: 'user', unreadForStaff: 1, unreadForUser: 0 });
    await store.append({ threadUid: uid, from: 'user', senderUid: uid, senderEmail: 'u@example.com', text: 'again' });
    const reply = await store.append({ threadUid: uid, from: 'staff', senderUid: 'admin', senderEmail: 'a@example.com', text: 'hi there' });
    // A staff message keeps the user's email and resets the staff counter.
    expect(reply.thread).toMatchObject({ email: 'u@example.com', lastSender: 'staff', unreadForStaff: 0, unreadForUser: 1 });

    const messages = await store.messages(uid);
    expect(messages.map((m) => m.text)).toEqual(['hello', 'again', 'hi there']);
    expect(messages[0]).toMatchObject({ id: first.message.id, threadUid: uid, from: 'user', senderEmail: 'u@example.com' });
    expect(await store.thread(uid)).toEqual(reply.thread);

    // What is actually written: no id field inside the message document, summary with updatedAt.
    const doc = await getFirestore(getFirebaseApp(PROJECT)).collection('supportThreads').doc(uid).collection('messages').doc(first.message.id).get();
    expect(doc.exists).toBe(true);
    expect(doc.data()).not.toHaveProperty('id');
  });

  it('returns the newest messages, oldest first, within the limit', async () => {
    const uid = fresh();
    for (const text of ['1', '2', '3', '4']) {
      await store.append({ threadUid: uid, from: 'user', senderUid: uid, senderEmail: null, text });
      await new Promise((r) => setTimeout(r, 3));
    }
    expect((await store.messages(uid, 2)).map((m) => m.text)).toEqual(['3', '4']);
  });

  it('marks read per side and handles a missing thread', async () => {
    const uid = fresh();
    expect(await store.markRead(uid, 'staff')).toBeNull();
    expect(await store.thread(uid)).toBeNull();
    expect(await store.messages(uid)).toEqual([]);
    await store.append({ threadUid: uid, from: 'user', senderUid: uid, senderEmail: null, text: 'x' });
    expect(await store.markRead(uid, 'staff')).toMatchObject({ unreadForStaff: 0 });
    expect((await store.thread(uid))?.unreadForStaff).toBe(0);
  });

  it('lists threads newest first without needing a composite index', async () => {
    const a = fresh();
    const b = fresh();
    await store.append({ threadUid: a, from: 'user', senderUid: a, senderEmail: null, text: 'a', userEmail: 'a@example.com' });
    await new Promise((r) => setTimeout(r, 5));
    await store.append({ threadUid: b, from: 'user', senderUid: b, senderEmail: null, text: 'b', userEmail: 'b@example.com' });
    const ids = (await store.threads(100)).map((t) => t.uid);
    expect(ids.indexOf(b)).toBeLessThan(ids.indexOf(a));
    expect(ids.indexOf(a)).toBeGreaterThanOrEqual(0);
  });

  it('keeps the unread counter exact under concurrent sends', async () => {
    const uid = fresh();
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        store.append({ threadUid: uid, from: 'user', senderUid: uid, senderEmail: null, text: `m${i}` }),
      ),
    );
    expect((await store.thread(uid))?.unreadForStaff).toBe(5);
    expect(await store.messages(uid)).toHaveLength(5);
  }, 60_000);
});
