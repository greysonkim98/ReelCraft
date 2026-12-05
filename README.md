# ReelCraft

ReelCraft turns phone video clips into a vertical reel of up to 60 seconds, with AI-generated captions, optional narration, and background music. The default output is a 720 x 1280 (9:16) MP4. This CPSC-449 semester project combines an Express backend, Firebase Authentication, Firestore, external APIs, and a Next.js client.

Video analysis, trimming, narration synthesis, caption burn-in, and encoding run in the browser. Original video files are not uploaded. Caption requests can send sampled scene-grid JPEGs, scene metadata, prompts, and notes to the backend and Groq. Those request images are not persisted in project records.

## Project and submission information

| Item                | Details                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------- |
| Course              | CPSC-449: Web Back-End Engineering                                                          |
| Repository          | https://github.com/greysonkim98/ReelCraft                                                   |
| Team members        | Daniel Price and Minjae Kim                                                                 |
| Public frontend URL | [ReelCraft](https://reelcraft-4a7a7.web.app/)                                               |
| Public backend URL  | [ReelCraft API](https://reelcraft-api-yrhq.onrender.com/)                                   |
| Presentation        | Done |

The frontend is hosted on Firebase Hosting and the backend on Render. Hosting configuration and a frontend deployment workflow are included.

## Main features

- Google and email/password sign-in through Firebase Authentication.
- Browser-based clip analysis, scene selection, caption editing, rendering, preview, and MP4 download.
- Groq caption generation using scene metadata and optional frame grids, with fallback captions when generation fails.
- Optional browser-based Kokoro narration, including audio caching and preview.
- Optional licensed background music through Epidemic Sound, with search, preview, selection, volume control, and export reporting.
- Firestore project records, saved user styles, transactional daily usage counters, and protected CRUD endpoints.
- IPinfo country/ASN enrichment, a 24-hour lookup cache, daily network activity, and optional ASN verification.
- User, support, and admin roles; account management, runtime limits, temporary network restrictions, and audited management actions.
- Authenticated Socket.IO progress reporting and broadcasts scoped to the same account. Displaying incoming progress in the frontend remains unfinished.

## Technology and architecture

| Layer                 | Technologies and responsibilities                                                                     |
| --------------------- | ----------------------------------------------------------------------------------------------------- |
| Frontend              | Next.js 15, React 19, TypeScript, Firebase client SDK, ffmpeg.wasm, Kokoro, Socket.IO client          |
| Backend               | Node.js, Express 4, TypeScript, Zod, Firebase Admin SDK, Socket.IO, Helmet, CORS, rate limiting, Pino |
| Persistence           | Cloud Firestore `(default)` database; Firebase Authentication manages identities and passwords        |
| Hosting configuration | Render for the API; Firebase Hosting for the static frontend                                          |
| Verification          | Vitest, TypeScript, ESLint, browser/media verification scripts                                        |

```text
frontend/                Next.js pages, components, browser media processing
  lib/ffmpeg/            Analysis, selection, captions, audio mixing, encoding
  lib/auth.tsx           Firebase sign-in and server role synchronization
  lib/api.ts             Authenticated backend requests
  lib/realtime.ts        Outgoing progress reporting
backend/src/
  routes/                HTTP endpoints and request orchestration
  middleware/            Validation, network checks, error handling
  services/              Auth, projects, usage, APIs, realtime, administration
  config/                Environment loading and validation
  lib/                   Firebase setup, IP utilities, application errors
shared/src/              Shared schemas, types, constants, role definitions
scripts/                 Browser, media, CRUD, and security verification
docs/                    Detailed setup and feature documentation
```

The browser analyzes selected clips and submits a validated caption request. The backend verifies the Firebase ID token, checks account/network restrictions and quotas, calls Groq, and stores the project metadata. The browser renders the original local clips with captions and optional audio. Administrative actions use separate server-authorized routes.

## API integrations

| API                                                     | Course category                               | Meaningful use                                                                                                    | Authentication                                      |
| ------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| [IPinfo Lite](https://ipinfo.io/developers/lite-api)    | Public third-party API                        | Adds country and ASN data to caption-request network activity at `/admin/ips`; supports an optional ASN watchlist | Backend bearer token                                |
| ReelCraft REST API                                      | Private/protected API created by this project | Manages projects, preferences, quotas, verification, and administrative workflows                                 | Firebase ID token; owner and role checks            |
| [Groq](https://console.groq.com/docs/overview)          | Additional third-party API                    | Generates captions and narration text from scene information and optional frame grids                             | Backend API key                                     |
| [Epidemic Sound](https://developers.epidemicsound.com/) | Optional additional API                       | Licensed music search, previews, download links, and export reporting                                             | Backend partner API key and eligible license access |

Here, public API means a third-party service available to developers; IPinfo still requires a token. Firebase Authentication is also integrated for identity management. Provider credentials stay on the backend; `NEXT_PUBLIC_*` values are public frontend configuration.

Default AI limits are 3 uses per regular account per UTC day and 60 service-wide. Administrators can change runtime limits. Provider limits and music licensing also apply. IPinfo failures return unknown metadata without disabling account/global quotas; private addresses are skipped. IPinfo Lite supplies country and ASN information, not VPN detection. See [IPinfo setup](docs/ipinfo.md) and [music integration](docs/background-music.md) for configuration, caching, and failure behavior.

## Database model and CRUD

Firestore stores edit metadata rather than source video files. Firebase Authentication UID links users to their projects and activity.

| Collection/document            | Data and relationships                                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `users/{uid}`                  | Profile, role, saved style, account restrictions, management version                                        |
| `projects/{projectId}`         | Owner `uid`, title, prompt, notes, scenes, script, model/source, progress, optional style/music, timestamps |
| `dailyStats/{id}`              | Transactional per-account, global, and optional per-IP daily usage counters                                 |
| `aiUsage/{id}`                 | Account/project references, model/source, call count, optional network metadata                             |
| `ipInfoCache/{ipHash}`         | Allowlisted country/ASN metadata and lookup expiration                                                      |
| `ipStats/{ipHash}_{day}`       | Daily network request and distinct-account counts; `accounts` subcollection records membership              |
| `networkVerifications/{id}`    | Expiration of verification scoped to an account and IP hash                                                 |
| `networkRestrictions/{ipHash}` | Temporary AI request block, reason, expiration, version                                                     |
| `runtimeConfig/limits`         | Versioned effective application limits                                                                      |
| `runtimeConfig/adminLimits`    | Versioned per-account AI quota for admin accounts                                                           |
| `adminAudit/{id}`              | Actor, action, target, reason, before/after values, timestamp                                               |

Project CRUD is available through the authenticated API:

| Operation | Workflow                                                                          |
| --------- | --------------------------------------------------------------------------------- |
| Create    | `POST /api/v1/ai/script` generates a script and creates its project record        |
| Read      | `GET /api/v1/projects` and `GET /api/v1/projects/:id` return the caller's records |
| Update    | `PATCH /api/v1/projects/:id` updates allowlisted fields                           |
| Delete    | `DELETE /api/v1/projects/:id` removes the caller's record                         |

Project endpoints enforce ownership; cross-account access returns 404. Firestore rules restrict client access, and backend Admin SDK operations enforce authorization in application code. The listing query uses the `uid`/`updatedAt` composite index in `firestore.indexes.json`.

The current My projects page displays example reels, and its details page uses browser preview data. Demonstrate actual database CRUD through the protected API until those screens are connected to saved records.

## Authentication and authorization

Enable Google and Email/Password providers in Firebase Authentication. The frontend sends `Authorization: Bearer <Firebase ID token>` to protected endpoints. The backend validates the token and checks account restrictions. Firebase manages passwords; application records do not store passwords.

| Role      | Permissions                                                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------------- |
| `user`    | Own projects, preferences, usage, caption requests, music, network verification                                           |
| `support` | Management overview, user/network activity, limited suspension management for regular users                               |
| `admin`   | Support capabilities plus role changes, account deactivation/restoration, network blocks, runtime settings, audit history |

Roles are server-owned in `users/{uid}.role`. Missing or unknown roles grant no management access. Provision the first admin by setting an existing signed-in user's profile role to `admin` through an authorized Firebase console account. Subsequent role changes use the management console. See [admin management](docs/admin-management.md) for exact permissions and safeguards.

Optional ASN step-up verification uses Firebase App Check limited-use tokens. Successful verification lasts 10 minutes for the account/network pair and does not bypass quotas or manual restrictions.

## Local setup

Use Node.js `^20.19.0` or `>=22.12.0`, as specified in `package.json`, and npm. Chrome or Edge is useful for browser media testing. Native ffmpeg/ffprobe are needed only for the media verification script.

1. Run `npm ci` from the repository root.
2. If the root `.env` does not exist, copy `.env.example` to `.env`. Preserve existing configured files.
3. Configure the backend values below. For persistence and real admin sessions, set `STORE=firestore` and provide Firebase Admin credentials. Local Application Default Credentials setup is described in [IPinfo setup](docs/ipinfo.md).
4. Create `frontend/.env.local` with the frontend configuration below. Enable Firebase sign-in providers and authorize localhost in the project.
5. Run these commands in separate terminals:

```sh
npm run dev:backend
```

```sh
npm run dev:frontend
```

On Windows PowerShell, use `npm.cmd` if execution policy blocks `npm.ps1`.

Open `http://localhost:3000/login`. Check `http://localhost:4000/api/v1/health`; it must return JSON. The optional Firebase Emulator UI uses port 4002. For real Firebase accounts, leave `NEXT_PUBLIC_AUTH_EMULATOR`, `FIREBASE_AUTH_EMULATOR_HOST`, and `FIRESTORE_EMULATOR_HOST` unset. See [local testing](docs/local-testing.md) for the separate emulator workflow.

### Backend environment: root `.env`

Use `.env.example` as the starting template. These values are read by `backend/src/config/env.ts`.

| Variable                                     | Purpose                                                                                  |
| -------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `PORT`, `NODE_ENV`                           | API port (default 4000) and runtime mode                                                 |
| `CLIENT_ORIGIN`                              | Comma-separated allowed origins; local default `http://localhost:3000`                   |
| `FIREBASE_PROJECT_ID`                        | Firebase project used for token validation and data                                      |
| `STORE`                                      | `firestore` for persistence; `memory` for temporary local tests                          |
| `FIREBASE_SERVICE_ACCOUNT_JSON`              | Service-account JSON or base64 JSON when not using Application Default Credentials       |
| `GROQ_API_KEY`                               | Required for real AI captions; without it the service uses fallback text                 |
| `GROQ_MODEL`, `GROQ_VISION_MODEL`            | Text and image-capable model identifiers; defaults are in shared configuration           |
| `AI_PER_USER_PER_DAY`, `GLOBAL_DAILY_AI_CAP` | Initial regular-account and global quotas; defaults 3 and 60                             |
| `IP_DAILY_CAP`                               | Initial shared-IP cap; 0 disables it                                                     |
| `TRUST_PROXY_HOPS`                           | 0 for direct localhost; configured Render topology uses 1; verify actual proxy topology  |
| `IPINFO_TOKEN`, `IP_HASH_SALT`               | Token and stable random salt for IPinfo; salt is also required for an enabled per-IP cap |
| `IPINFO_FLAGGED_ASNS`                        | Optional comma-separated ASN watchlist; empty disables ASN step-up checks                |
| `FIREBASE_WEB_APP_ID`                        | Required with ASN step-up; must match the frontend Firebase app                          |
| `EPIDEMIC_SOUND_API_KEY`                     | Optional licensed music integration                                                      |

Production forbids `STORE=memory` and Firebase emulator overrides. Keep `IP_HASH_SALT` stable across restarts/deployments. Never commit service-account files, tokens, or `.env` files.

### Frontend environment: `frontend/.env.local`

```dotenv
NEXT_PUBLIC_API_URL=http://localhost:4000
NEXT_PUBLIC_FIREBASE_API_KEY=<Firebase web app API key>
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=<Firebase authorized auth domain>
NEXT_PUBLIC_FIREBASE_PROJECT_ID=<Firebase project ID>
NEXT_PUBLIC_FIREBASE_APP_ID=<Firebase web app ID>
NEXT_PUBLIC_RECAPTCHA_SITE_KEY=
NEXT_PUBLIC_OPERATOR_NAME=
NEXT_PUBLIC_CONTACT_EMAIL=
```

The reCAPTCHA site key is needed for production network verification. Configure its provider and backend token-verifier permissions as described in [IPinfo setup](docs/ipinfo.md), which also covers the local debug provider. Operator/contact values populate the legal pages. Frontend public configuration is compiled into production builds; changing it requires rebuilding.

## REST API summary

Paths below are relative to `/api/v1`. Except `/health`, endpoints require a Firebase ID token. Request/response types and validation rules are in `shared/src/`.

| Method and path                               | Purpose / access                                                    |
| --------------------------------------------- | ------------------------------------------------------------------- |
| `GET /health`                                 | Public health check                                                 |
| `POST /me/session`                            | Create/refresh profile and return server-owned role                 |
| `GET /me/usage`                               | Account's daily AI usage                                            |
| `PUT /me/style`                               | Save account's style preference                                     |
| `GET /config`                                 | Effective runtime settings                                          |
| `POST /ai/script`                             | Generate captions and create project; restrictions and quotas apply |
| `GET /projects`, `GET /projects/:id`          | List/read owned projects                                            |
| `PATCH /projects/:id`, `DELETE /projects/:id` | Update/delete owned projects                                        |
| `GET /music/search?term=...`                  | Search available music                                              |
| `POST /music/:id/preview`                     | Request preview link                                                |
| `POST /music/:id/download`                    | Request eligible licensed download link                             |
| `POST /music/:id/export`                      | Report music export usage                                           |
| `POST /me/network-verification`               | Consume `X-Firebase-AppCheck` token and verify account/network      |
| `GET /admin/overview`, `GET /admin/users`     | Support/admin management views                                      |
| `POST /admin/users/:uid/actions`              | Role-dependent account management                                   |
| `GET /admin/ips`, `GET /admin/ips/:hash`      | Support/admin network summaries and details                         |
| `PUT /admin/ips/:hash/restriction`            | Admin network restriction management                                |
| `GET /admin/settings`, `PUT /admin/settings`  | Admin runtime controls                                              |
| `GET /admin/audit`                            | Admin audit history                                                 |

Example authenticated read, using a Firebase ID token from your own signed-in test session:

```sh
curl http://localhost:4000/api/v1/projects \
  -H "Authorization: Bearer <Firebase ID token>"
```

### Real-time behavior

Socket.IO authenticates connections using `auth: { token: <Firebase ID token> }`. The editor reports `project:progress`; the backend validates ownership, persists stage changes, and broadcasts progress to other connections belonging to the same account. Script creation also emits `script:ready`.

Connections have a 2-minute idle timeout, 15-minute maximum lifetime, and default 50-connection cap. Rooms are held in process memory, so this implementation expects one backend instance unless a shared adapter is added. The frontend currently reports progress but does not subscribe to incoming project updates. A receiving UI is required for a complete visible cross-device demo.

## Build and verification

```sh
npm test
npm run typecheck
npm run lint
npm run build
```

The latest local review passed 147 backend tests, 94 frontend tests, type checking, and the production build. Tests mock external APIs; passing tests do not establish deployed service availability. The build reports a Kokoro/Transformers bundling warning that still needs browser verification.

Default lint currently scans generated `frontend/.next-dev` files when that directory exists. Until the ignore configuration is corrected, this command checks source successfully:

```sh
npm run lint -- --ignore-pattern "frontend/.next-dev/**"
```

Additional checks:

- `npm run verify:render`: native ffmpeg/ffprobe media verification.
- `npm run test:rules`: Firestore rules checks using the emulator; requires Java and Firebase CLI dependencies.
- `scripts/verify-crud.ts`: opt-in live Firebase CRUD verification requiring a running backend and service-account credentials. It creates test identities/records and cleans up fixtures; inspect its fixed fixture IDs before running against a shared project.
- Manual browser checks: sign-in, captions, narration, music, rendering/download, role boundaries, network activity. Localhost requests intentionally show local/private with unknown country/ASN.

## Deployment

The deployment configuration uses `render.yaml` for the backend and `firebase.json` for the frontend, Firestore rules, and indexes. See [deployment checklist](docs/launch-checklist.md) and [IPinfo deployment setup](docs/ipinfo.md) for context; verify historical checklist statements against current code.

1. Configure Firebase Authentication providers/domains, the `(default)` Firestore database, and authorized backend credentials. Deploy the repository's rules and indexes through your Firebase CLI configuration.
2. Configure the Render service from `render.yaml`. It builds shared/backend packages, starts `node backend/dist/index.js`, and checks `/api/v1/health`. The blueprint currently targets branch `DanielPrice` with automatic deployment disabled; confirm the intended release branch.
3. Set production secrets, `STORE=firestore`, allowed frontend origins, and verified proxy configuration. Preserve the generated IP hashing salt. Add App Check permissions/provider configuration if enabling ASN verification.
4. Set frontend public values to the deployed HTTPS backend and Firebase web app configuration. Keep emulator overrides unset.
5. Build the shared package and export the frontend:

   ```sh
   npm run build -w shared
   npm run export -w frontend
   ```

6. Deploy `frontend/out` to Firebase Hosting. `.github/workflows/deploy-frontend.yml` also deploys from `main` when required repository variables and the Firebase deployment secret are configured.
7. Verify public health, sign-in, persistent CRUD, role restrictions, captions, WebSockets, network records, and browser rendering. Check the deployed health endpoint at https://reelcraft-api-yrhq.onrender.com/api/v1/health.

Firebase Hosting applies cross-origin isolation headers needed for multithreaded ffmpeg on editor routes. Preserve these when changing hosting providers. Media processing remains in the browser; hosting still serves substantial ffmpeg/model assets.

## Media implementation notes

- Thread counts are capped in [threads.ts](frontend/lib/ffmpeg/threads.ts) to avoid worker-pool hangs.
- [filters.ts](frontend/lib/ffmpeg/filters.ts) avoids problematic RGB conversions observed during experiments.
- More than 20 input clips trigger the single-threaded core.
- The ffmpeg core includes GPL-licensed components. The app provides `/licenses`; review distribution obligations before a public release.

## Further documentation

- [Local testing and emulator workflow](docs/local-testing.md)
- [IPinfo, credentials, App Check, and network activity](docs/ipinfo.md)
- [Roles, management controls, restrictions, audit history](docs/admin-management.md)
- [Background music and provider licensing](docs/background-music.md)
- [Narration caching](docs/voice-caching.md)
- [Deployment checklist](docs/launch-checklist.md)
- [Historical component experiments](docs/component-audit.md)

Some older documents contain historical status or test counts. Use current implementation and verification commands when reproducing behavior.
