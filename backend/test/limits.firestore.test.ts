// Runtime limits (runtimeConfig/*) and daily usage counters (dailyStats/*) against the Firestore
// emulator, through the real HTTP routes. Runs only when FIRESTORE_EMULATOR_HOST is set:
//   firebase emulators:exec --only firestore --project demo-reelcraft-limits \
//     "npx vitest run test/limits.firestore.test.ts"
import { getFirestore } from 'firebase-admin/firestore';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { loadEnv } from '../src/config/env';
import { getFirebaseApp } from '../src/lib/firebase';
import { createAdminStore, createFirestoreAdminStorage } from '../src/services/admin';
import { createMemoryNetworkStore } from '../src/services/networks';
import { createMemoryProjectStore } from '../src/services/projects';
import { createFirestoreUsageStore, utcDay } from '../src/services/usage';
import { createFirestoreUserStore } from '../src/services/users';
import { fakeVerifier, makeRequest } from './helpers';

const PROJECT = 'demo-reelcraft-limits';
const host = process.env.FIRESTORE_EMULATOR_HOST;
const DEFAULTS = {
  aiPerUserPerDay: 3,
  globalDailyAiCap: 60,
  ipDailyCap: 0,
  maxClips: 10,
  maxOutputSeconds: 60,
};

describe.runIf(!!host)('runtimeConfig + dailyStats (Firestore emulator)', () => {
  const db = () => getFirestore(getFirebaseApp(PROJECT));
  const generateScript = vi.fn();
  const admin = createAdminStore(createFirestoreAdminStorage(PROJECT), DEFAULTS);
  // A fresh app per test: the in-memory 5/min burst limiter must not carry over between tests.
  const makeApp = () => createApp({
    env: loadEnv({ NODE_ENV: 'test' }),
    users: createFirestoreUserStore(PROJECT),
    admin,
    usage: createFirestoreUsageStore(PROJECT),
    networks: createMemoryNetworkStore(),
    projects: createMemoryProjectStore(),
    verifier: fakeVerifier,
    script: { generateScript },
    ipinfo: {
      lookup: async () => ({
        ipHash: 'a'.repeat(32),
        status: 'ok',
        info: { country: 'Test', countryCode: 'US', asn: 'AS1', asName: 'Test', asDomain: null },
      }),
    },
  });
  let app = makeApp();
  const auth = (uid: string) => ({ Authorization: `Bearer good-${uid}` });
  const day = utcDay();
  const count = async (id: string) =>
    ((await db().doc(`dailyStats/${id}`).get()).data()?.count as number | undefined) ?? 0;
  const generate = (uid: string, scenes = 3) =>
    request(app).post('/api/v1/ai/script').set(auth(uid)).send(makeRequest(scenes));
  const usage = async (uid: string) =>
    (await request(app).get('/api/v1/me/usage').set(auth(uid)).expect(200)).body;
  /** Same shape an operator would type in the Firebase console. */
  const consoleWrite = (path: string, data: object) => db().doc(path).set(data);

  beforeEach(async () => {
    await fetch(
      `http://${host}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`,
      { method: 'DELETE' },
    );
    app = makeApp();
    generateScript.mockReset();
    generateScript.mockResolvedValue({
      script: { title: 'Test', scenes: [] },
      source: 'llm',
      model: 'test',
      calls: 1,
      repairedScenes: [],
    });
    for (const [uid, role] of [
      ['alice', 'user'],
      ['bob', 'user'],
      ['root', 'admin'],
    ])
      await db().doc(`users/${uid}`).set({ role, email: `${uid}@example.com`, version: 0 });
  });

  it('uses env defaults while runtimeConfig/limits does not exist', async () => {
    const config = (await request(app).get('/api/v1/config').set(auth('alice')).expect(200)).body;
    expect(config).toEqual({ limits: DEFAULTS, version: 0, updatedAt: null });
    expect(await usage('alice')).toMatchObject({ used: 0, limit: 3, remaining: 3 });
  });

  it('applies a console-edited limits doc, merged over defaults', async () => {
    await consoleWrite('runtimeConfig/limits', { limits: { aiPerUserPerDay: 2 }, version: 5 });
    const config = (await request(app).get('/api/v1/config').set(auth('alice')).expect(200)).body;
    expect(config.limits).toEqual({ ...DEFAULTS, aiPerUserPerDay: 2 });
    expect(config.version).toBe(5);
    expect(await usage('alice')).toMatchObject({ used: 0, limit: 2, remaining: 2 });
  });

  it('decrements remaining on each use and blocks at the configured limit', async () => {
    await consoleWrite('runtimeConfig/limits', { limits: { aiPerUserPerDay: 2 } });
    const first = await generate('alice').expect(200);
    expect(first.body.usage).toMatchObject({ used: 1, limit: 2, remaining: 1 });
    const second = await generate('alice').expect(200);
    expect(second.body.usage).toMatchObject({ used: 2, limit: 2, remaining: 0 });
    const third = await generate('alice').expect(429);
    expect(third.body.code).toBe('DAILY_LIMIT');
    expect(third.body.details?.reason ?? third.body.reason).toBe('user');

    expect(await count(`u_alice_${day}`)).toBe(2);
    expect(await count(`global_${day}`)).toBe(2);
    expect(generateScript).toHaveBeenCalledTimes(2);
    expect(await usage('alice')).toMatchObject({ used: 2, remaining: 0 });
    // Another account keeps its own counter.
    expect(await usage('bob')).toMatchObject({ used: 0, remaining: 2 });
  });

  it('picks up a changed limit on the next request, keeping the counter', async () => {
    await consoleWrite('runtimeConfig/limits', { limits: { aiPerUserPerDay: 1 } });
    await generate('alice').expect(200);
    await generate('alice').expect(429);
    await consoleWrite('runtimeConfig/limits', { limits: { aiPerUserPerDay: 3 } });
    expect(await usage('alice')).toMatchObject({ used: 1, limit: 3, remaining: 2 });
    await generate('alice').expect(200);
    expect(await count(`u_alice_${day}`)).toBe(2);
    // Lowering it below what was used blocks at once and shows 0 remaining, not negative.
    await consoleWrite('runtimeConfig/limits', { limits: { aiPerUserPerDay: 1 } });
    expect(await usage('alice')).toMatchObject({ used: 2, limit: 1, remaining: 0 });
    await generate('alice').expect(429);
  });

  it('aiPerUserPerDay 0 pauses generation without touching counters', async () => {
    await consoleWrite('runtimeConfig/limits', { limits: { aiPerUserPerDay: 0 } });
    await generate('alice').expect(429);
    expect(await count(`u_alice_${day}`)).toBe(0);
    expect(generateScript).not.toHaveBeenCalled();
  });

  it('enforces globalDailyAiCap across accounts', async () => {
    await consoleWrite('runtimeConfig/limits', { limits: { globalDailyAiCap: 2 } });
    await generate('alice').expect(200);
    await generate('bob').expect(200);
    const blocked = await generate('alice').expect(429);
    expect(JSON.stringify(blocked.body)).toContain('global');
    expect(await count(`global_${day}`)).toBe(2);
    expect(await count(`u_alice_${day}`)).toBe(1);
  });

  it('enforces maxOutputSeconds before spending a use', async () => {
    await consoleWrite('runtimeConfig/limits', { limits: { maxOutputSeconds: 5 } });
    // makeRequest(3): three 3-second scenes = 9 s.
    const res = await generate('alice').expect(400);
    expect(res.body.code).toBe('RUNTIME_LIMIT');
    expect(await count(`u_alice_${day}`)).toBe(0);
    await generate('alice', 1).expect(200);
  });

  it('admins use runtimeConfig/adminLimits and still count toward the global cap', async () => {
    expect(await usage('root')).toMatchObject({ limit: 100 });
    await consoleWrite('runtimeConfig/adminLimits', { aiPerUserPerDay: 1 });
    expect(await usage('root')).toMatchObject({ limit: 1 });
    await generate('root').expect(200);
    await generate('root').expect(429);
    expect(await count(`global_${day}`)).toBe(1);
    // A regular user is unaffected by adminLimits.
    expect(await usage('alice')).toMatchObject({ limit: 3 });
  });

  it('refunds the use when the LLM was never reached or the call failed', async () => {
    generateScript.mockResolvedValueOnce({
      script: { title: 'Fallback', scenes: [] },
      source: 'fallback',
      model: null,
      calls: 0,
      repairedScenes: [],
    });
    expect((await generate('alice').expect(200)).body.usage).toMatchObject({ used: 0, remaining: 3 });
    generateScript.mockRejectedValueOnce(new Error('boom'));
    await generate('alice').expect(500);
    expect(await count(`u_alice_${day}`)).toBe(0);
    expect(await count(`global_${day}`)).toBe(0);
  });

  it('never lets concurrent requests exceed the limit', async () => {
    await consoleWrite('runtimeConfig/limits', { limits: { aiPerUserPerDay: 3 } });
    const results = await Promise.all(Array.from({ length: 5 }, () => generate('alice')));
    expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    expect(results.filter((r) => r.status === 429)).toHaveLength(2);
    expect(await count(`u_alice_${day}`)).toBe(3);
  }, 60_000);

  it('PUT /admin/settings writes a versioned doc + audit that the quota then follows', async () => {
    const limits = { ...DEFAULTS, aiPerUserPerDay: 1 };
    const res = await request(app)
      .put('/api/v1/admin/settings')
      .set(auth('root'))
      .send({ limits, version: 0, reason: 'Emulator check' })
      .expect(200);
    expect(res.body).toMatchObject({ limits, version: 1 });
    const stored = (await db().doc('runtimeConfig/limits').get()).data();
    expect(stored).toMatchObject({ limits, version: 1 });
    const audit = await db().collection('adminAudit').get();
    expect(audit.docs.map((d) => d.data().action)).toEqual(['limits.updated']);
    await request(app)
      .put('/api/v1/admin/settings')
      .set(auth('root'))
      .send({ limits, version: 0, reason: 'Stale write' })
      .expect(409);
    await generate('alice').expect(200);
    await generate('alice').expect(429);
  });

  it('seeds missing runtimeConfig docs from defaults and never overwrites existing ones', async () => {
    expect((await admin.ensureRuntimeConfig()).sort()).toEqual([
      'runtimeConfig/adminLimits',
      'runtimeConfig/limits',
    ]);
    expect((await db().doc('runtimeConfig/limits').get()).data()).toMatchObject({
      limits: DEFAULTS,
      version: 1,
    });
    expect((await db().doc('runtimeConfig/adminLimits').get()).data()).toMatchObject({
      aiPerUserPerDay: 100,
      version: 1,
    });
    // From here on the Firestore values drive the service, not the in-code defaults.
    await consoleWrite('runtimeConfig/adminLimits', { aiPerUserPerDay: 7, version: 1 });
    expect(await admin.ensureRuntimeConfig()).toEqual([]);
    expect(await usage('root')).toMatchObject({ limit: 7 });
  });

  // Probes for docs edited by hand in the console with the wrong type.
  it('falls back to defaults for malformed console values in runtimeConfig/limits', async () => {
    await consoleWrite('runtimeConfig/limits', {
      limits: { aiPerUserPerDay: '2', globalDailyAiCap: null },
    });
    const config = (await request(app).get('/api/v1/config').set(auth('alice')).expect(200)).body;
    // Without the fallback, globalDailyAiCap: null made `0 >= null` true and blocked everyone.
    expect(config.limits).toEqual(DEFAULTS);
    await generate('alice').expect(200);
  });
});
