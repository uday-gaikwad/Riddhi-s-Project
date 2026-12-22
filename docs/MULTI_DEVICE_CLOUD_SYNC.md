# Smart College Treasure Hunt — Multi-Device Cloud Sync (Feature Branch)

This branch (`feature/multi-device-cloud-sync`) adds an optional multi-device mode while
keeping the original single-file static app (`index.html`) as the UI and local fallback.

Nothing in this document has been applied to production. The production branch (`main`)
and the live Vercel project were not modified.

## What changed

- **Frontend (`index.html`, still vanilla JS)** — the existing UI, styling, animations,
  camera scanner, marker generation and image-recognition code are untouched in behaviour.
  A small cloud layer was added that boots *before* the original `seedInitialState(); render();`:
  - `GET /api/config` tells the page whether the deployment has cloud mode configured.
  - **Cloud mode**: Supabase Auth (email + password) creates student accounts. Game state
    (treasures, users, discoveries, event title/start time) is read from `/api/state` and
    refreshed every ~12 s and on tab focus/visibility. `saveStateToStorage()` becomes a
    no-op, so game progress is never mirrored into `localStorage`. Scanning a marker calls
    `POST /api/claim`; the treasure-found modal opens only after PostgreSQL accepts the claim.
  - **Local mode**: if cloud env vars are missing (or the Supabase JS CDN is unreachable)
    the app runs exactly like the original localStorage version.
  - Admin login/actions call `/api/admin/*`. The admin UI has a new **Generate 10 Default
    Treasures** button when no treasures exist yet (it uses the same marker/art generator).
  - `esc()` had a committed syntax error (`str ? ? ''`) on `main`; it is fixed on this
    branch to `str ?? ''`.
  - Password inputs now require at least 6 characters (Supabase Auth default).

- **Backend (`api/`, `server/`)** — Vercel Node Serverless Functions using direct
  PostgreSQL access (`pg`) over a Supabase connection string:
  | Endpoint | Method | Auth | Purpose |
  | --- | --- | --- | --- |
  | `/api/config` | GET | public | Returns `{cloudEnabled, supabaseUrl, supabaseAnonKey, pollIntervalMs}` only |
  | `/api/state` | GET | optional student Bearer token | Non-admin snapshot: marker data only for undiscovered treasures; full details only for the caller's own discovered treasures; user list (no emails/hashes), discoveries, event settings |
  | `/api/claim` | POST | student Bearer token | Atomic claim via `public.claim_treasure(uuid, text)`; points and user id come from the DB/token, never from the client; duplicate → `409 {code:"already_claimed"}` |
  | `/api/admin/login` | POST | passphrase | Verifies `ADMIN_PASSPHRASE_HASH` (scrypt), signs HMAC admin token; rate limited (8 failures / 10 min / IP) |
  | `/api/admin/state` | GET | admin token | Full snapshot including inactive treasures |
  | `/api/admin/treasures` | POST | admin token | `create`, `create_many`, `update`, `toggle`, `delete` (soft delete keeps discovery history) |
  | `/api/admin/settings` | POST | admin token | Rename event title or `action:"reset"` (deletes discoveries, resets start time, keeps treasures) |

  Student identity is verified with `GET ${SUPABASE_URL}/auth/v1/user` using the user's
  Bearer access token and the anon key. Admin tokens are HMAC-SHA256 (`ADMIN_SESSION_SECRET`)
  and are never accepted as student tokens.

- **Database (`supabase/migrations/20261222000001_multi_device_cloud_sync.sql`)**:
  - Tables `public.profiles`, `public.treasures` (with `deleted_at`), `public.discoveries`
    (`UNIQUE (user_id, treasure_id)`), `public.game_settings` (single row).
  - Trigger `on_auth_user_created` on `auth.users` creates the profile with name from
    `raw_user_meta_data.full_name`.
  - `public.claim_treasure(uuid, text)` inserts with `ON CONFLICT (user_id, treasure_id) DO NOTHING`
    and returns a jsonb result (`claimed`, `already_claimed`, `treasure_not_found`,
    `profile_not_found`, `invalid_request`).
  - RLS enabled on all four tables with no policies, and all privileges revoked from
    `anon` and `authenticated`. Only the server-side Postgres role used by the API
    (and `service_role` for `claim_treasure`) can read/write. Direct browser access to
    the Supabase REST/Realtime endpoints cannot read or modify game data.

## Environment variables (set on the new Preview-only Vercel project or in `.env` locally)

| Variable | Secret? | Notes |
| --- | --- | --- |
| `SUPABASE_URL` | no | `https://<project-ref>.supabase.co` |
| `SUPABASE_ANON_KEY` | no | Public anon/publishable key from Supabase → Settings → API |
| `DATABASE_URL` | **yes** | Supabase Postgres connection string. Use the transaction pooler URI (`...pooler.supabase.com:6543/postgres`) in serverless; direct connection works for a dedicated project too. |
| `ADMIN_PASSPHRASE_HASH` | **yes** | Output of `npm run hash:admin -- "your passphrase"` |
| `ADMIN_SESSION_SECRET` | **yes** | Long random string (>= 32 chars), e.g. `openssl rand -hex 32` |
| `ADMIN_SESSION_TTL_SECONDS` | optional | Defaults to `7200` |
| `CLOUD_POLL_INTERVAL_MS` | optional | Client sync interval (min 4000, default 12000) |

Local development only: `DATABASE_SSL=0` when pointing at a local Postgres without SSL.

## Local verification (no cloud account needed)

Requires Node 20+, internet access for the first `npm install` (embedded PostgreSQL and
Playwright deps are downloaded into `tests/node_modules`), and Chrome/Chromium.

```powershell
npm install
npm --prefix tests install
npm run test:api    # 21 backend integration tests against a real local PostgreSQL + migration
npm run test:e2e    # 17 Chrome E2E tests (two student devices, duplicate claim, admin UI, local fallback)
```

The test harness (`tests/helpers/harness.cjs`) starts an embedded PostgreSQL, applies the
real migration, runs the real `api/*.js` handlers, and emulates Supabase Auth's
`/auth/v1` endpoints so the real Supabase JS client can register/login/refresh in Chrome.
It never contacts Vercel or a cloud Supabase project.

## Cloud setup (Preview only — production untouched)

1. **Create a Supabase project** dedicated to this feature (do not reuse production data).
   In the SQL editor (or `supabase db push` after `supabase link --project-ref <ref>`), apply
   `supabase/migrations/20261222000001_multi_device_cloud_sync.sql`.
2. **Auth settings**: Email provider enabled. Either disable "Confirm email" for demo use or
   keep it enabled (the UI shows a check-your-email message and does not force a session).
3. **Vercel**: create a **new separate Vercel project** under the `purav1415` account
   (never link or modify the production project). Add the env vars above to **Preview**
   only (`vercel env add NAME preview`). Push only `feature/multi-device-cloud-sync`
   and run `vercel deploy` (no `--prod`). Never promote the deployment.
4. Smoke test the Preview URL on two separate browser profiles/devices:
   register two students, have the admin unlock `/admin` with the configured passphrase,
   generate the 10 default treasures, scan markers on both devices, verify the leaderboard
   updates across devices and that a second scan of the same marker on the same account
   is rejected.

## Migration / rollback notes if this is ever promoted (requires explicit approval)

- **Before promotion**: back up the target database (`pg_dump`), verify the migration on a
  staging/preview Supabase project, and confirm the target Supabase project has no
  conflicting objects. The migration only creates new objects (`profiles`, `treasures`,
  `discoveries`, `game_settings`, functions/triggers) and does not modify existing tables.
- **Promotion**: set the env vars in Production, apply the SQL migration, deploy `main`,
  then seed treasures via the admin panel. The original static app does not read these
  tables, so applying the migration is additive.
- **Rollback**: redeploy the previous immutable Vercel deployment (instant). To remove the
  schema changes, run:
  ```sql
  drop trigger if exists on_auth_user_created on auth.users;
  drop function if exists public.handle_new_user();
  drop function if exists public.claim_treasure(uuid, text);
  drop table if exists public.discoveries;
  drop table if exists public.treasures;
  drop table if exists public.game_settings;
  drop table if exists public.profiles;
  ```
  Export `public.discoveries` first if discovery history must be kept.
- Never run destructive migrations against production data without a backup and explicit
  owner approval.
