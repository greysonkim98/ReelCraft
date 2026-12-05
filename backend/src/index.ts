import { createServer } from 'node:http';
import pino from 'pino';
import { createApp } from './app';
import { loadEnv } from './config/env';
import { configureFirebase, parseServiceAccount } from './lib/firebase';
import { createFirebaseVerifier } from './services/auth';
import { createFirestoreProjectStore, createMemoryProjectStore } from './services/projects';
import { attachRealtime, noopNotifier, type Notifier } from './services/realtime';
import { createFirestoreChatStore, createMemoryChatStore } from './services/chat';
import { createScriptService } from './services/script';
import { createFirestoreUsageStore, createMemoryUsageStore } from './services/usage';
import { createFirestoreNetworkStore, createMemoryNetworkStore } from './services/networks';
import { createNetworkVerifier } from './services/networkVerification';
import { createFirestoreUserStore, createMemoryUserStore } from './services/users';
import {
  createAdminStore,
  createFirestoreAdminStorage,
  createMemoryAdminStorage,
} from './services/admin';

const env = loadEnv();
const logger = pino({ level: 'info' });

if (!env.FIREBASE_PROJECT_ID) {
  logger.error('FIREBASE_PROJECT_ID is not set: sign-in tokens cannot be verified.');
  process.exit(1);
}
const projectId = env.FIREBASE_PROJECT_ID;
if (env.FIREBASE_SERVICE_ACCOUNT_JSON)
  configureFirebase(parseServiceAccount(env.FIREBASE_SERVICE_ACCOUNT_JSON));

// Firestore needs real credentials or its emulator. Without either (a plain local run), keep the
// counters in memory; production forbids this in loadEnv().
const useMemory =
  env.STORE === 'memory' ||
  (env.STORE === undefined &&
    !process.env.FIRESTORE_EMULATOR_HOST &&
    env.NODE_ENV !== 'production');
const usage = useMemory ? createMemoryUsageStore() : createFirestoreUsageStore(projectId);
const projects = useMemory ? createMemoryProjectStore() : createFirestoreProjectStore(projectId);
const networks = useMemory ? createMemoryNetworkStore() : createFirestoreNetworkStore(projectId);
const networkVerifier = env.FIREBASE_WEB_APP_ID
  ? createNetworkVerifier(projectId, env.FIREBASE_WEB_APP_ID)
  : undefined;
const users = useMemory ? createMemoryUserStore() : createFirestoreUserStore(projectId);
const chat = useMemory ? createMemoryChatStore() : createFirestoreChatStore(projectId);
const admin = createAdminStore(
  useMemory
    ? createMemoryAdminStorage(
        'all' in users
          ? (users.all as Map<string, import('./services/users').UserRecord>)
          : undefined,
      )
    : createFirestoreAdminStorage(projectId),
  {
    aiPerUserPerDay: env.AI_PER_USER_PER_DAY,
    globalDailyAiCap: env.GLOBAL_DAILY_AI_CAP,
    ipDailyCap: env.IP_DAILY_CAP,
    maxClips: 10,
    maxOutputSeconds: 60,
  },
);
const verifier = createFirebaseVerifier(projectId);

const script = createScriptService({
  apiKey: env.GROQ_API_KEY,
  model: env.GROQ_MODEL,
  visionModel: env.GROQ_VISION_MODEL,
});

// Socket.IO attaches to the HTTP server that wraps the app, so the app gets a notifier that
// forwards to the real one once it exists.
let realtime: Notifier = noopNotifier;
const notifier: Notifier = {
  notify: (uid, event, payload) => realtime.notify(uid, event, payload),
};

const app = createApp({
  env,
  script,
  verifier,
  usage,
  projects,
  users,
  notifier,
  logger,
  networks,
  networkVerifier,
  admin,
  chat,
});
const server = createServer(app);
realtime = attachRealtime(server, {
  verifier,
  projects,
  users,
  chat,
  origins: env.CLIENT_ORIGIN.split(',').map((o) => o.trim()),
  logger,
});

// runtimeConfig in Firestore is the source of truth: create any missing doc from the defaults once.
admin
  .ensureRuntimeConfig()
  .then((created) => {
    if (created.length) logger.info({ created }, 'Seeded missing runtimeConfig documents.');
  })
  .catch((err: unknown) =>
    logger.error({ err }, 'Could not seed runtimeConfig; backend defaults stay in effect.'),
  );

server.listen(env.PORT, () => {
  logger.info(
    `ReelCraft backend listening on :${env.PORT} (${env.NODE_ENV}, store=${useMemory ? 'memory' : 'firestore'})`,
  );
  if (!useMemory && !env.FIREBASE_SERVICE_ACCOUNT_JSON && !process.env.FIRESTORE_EMULATOR_HOST) {
    logger.warn('No FIREBASE_SERVICE_ACCOUNT_JSON: relying on Google Cloud default credentials.');
  }
  if (useMemory)
    logger.warn('Usage counters and projects are kept in memory and reset on restart.');
  if (!env.GROQ_API_KEY)
    logger.warn('GROQ_API_KEY is not set: /ai/script will answer 500 CONFIG_MISSING.');
  if (!env.IPINFO_TOKEN) logger.warn('IPINFO_TOKEN is not set: network enrichment is disabled.');
});
