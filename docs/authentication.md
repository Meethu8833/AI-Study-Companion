# Authentication

Status: Phase 2. Email + password accounts, short-lived JWT access tokens and rotating
refresh tokens in an HttpOnly cookie. No social login, email verification or password
reset yet.

## Components

| Layer | File | Responsibility |
|---|---|---|
| Settings | `backend/app/core/config.py` | JWT, cookie and CORS settings, validated at startup |
| Primitives | `backend/app/core/security.py` | Argon2id hashing, JWT encode/decode, refresh-token generation and SHA-256 hashing |
| Service | `backend/app/services/auth.py` | Register, login, refresh rotation, logout. No FastAPI imports |
| Dependencies | `backend/app/api/deps.py` | `get_current_user` / `CurrentUser`, `require_trusted_origin`, `DbSession` |
| Endpoints | `backend/app/api/v1/endpoints/auth.py` | Thin handlers, cookie set/clear |
| Models | `backend/app/models/user.py`, `refresh_session.py` | `users`, `refresh_sessions` tables |
| Frontend client | `frontend/src/auth/session.ts` | In-memory access token, refresh, `authFetch` |
| Frontend state | `frontend/src/auth/AuthProvider.tsx`, `useAuth.ts` | React context for screens |

## Tokens and cookie

| | Access token | Refresh token |
|---|---|---|
| Format | JWT, HS256 (configurable HS384/HS512) | 256-bit random string (`secrets.token_urlsafe(32)`) |
| Lifetime | 15 minutes (`ACCESS_TOKEN_EXPIRE_MINUTES`) | 7 days (`REFRESH_TOKEN_EXPIRE_DAYS`), renewed on each refresh |
| Where the client keeps it | JavaScript memory only | HttpOnly cookie; JavaScript can't read it |
| How it is sent | `Authorization: Bearer <token>` | Browser sends the cookie to `/api/v1/auth/*` only |
| Server storage | None (stateless) | SHA-256 hash in `refresh_sessions.token_hash` |

Access-token claims: `sub` (user UUID), `type` (`"access"`), `iss`, `iat`, `exp`, `jti`.
All are required. Decoding pins the algorithm list (so `alg: none` and algorithm
confusion are rejected), checks the issuer and expiry, and rejects any `type` other than
`access`.

Refresh cookie attributes: `HttpOnly; SameSite=Lax; Path=/api/v1/auth; Max-Age=<7 days>`,
plus `Secure` unless `REFRESH_COOKIE_SECURE=false` (allowed only when
`ENVIRONMENT=development`). Because of the path, the cookie never travels with ordinary
API requests.

## Request flows

**Register** `POST /api/v1/auth/register` `{name, email, password}`
→ email trimmed and lower-cased, password hashed with Argon2id → `201` with
`{id, name, email, created_at}`. `409` if the email exists, `422` for invalid input. The
user is **not** logged in.

**Login** `POST /api/v1/auth/login` `{email, password}` (Origin checked)
→ `200 {access_token, token_type: "bearer", expires_in: 900}` and `Set-Cookie` with a new
refresh token. A new session *family* starts. Any failure (unknown email, wrong password,
inactive account) returns the same `401 "Incorrect email or password."`. Unknown emails
still run a dummy Argon2 verification so response time doesn't reveal whether an account
exists. Hashes made with outdated Argon2 parameters are upgraded on successful login.

**Authenticated request** e.g. `GET /api/v1/auth/me`
→ `get_current_user` reads the bearer token, validates it, loads the user and rejects
missing or inactive users with `401` + `WWW-Authenticate: Bearer`. The user ID comes only
from the verified token. New protected endpoints just declare `current_user: CurrentUser`.

**Refresh** `POST /api/v1/auth/refresh` (cookie, Origin checked)
1. Look up the session by the token's SHA-256 hash (plus a constant-time comparison).
2. Session already revoked → **reuse detected**: revoke every active session in the
   family, `401`.
3. Expired → `401`.
4. Claim it with `UPDATE … SET revoked_at = now() WHERE id = … AND revoked_at IS NULL AND
   expires_at > now()`. PostgreSQL row locking means only one concurrent request can
   claim a given token; the loser is treated as reuse (step 2).
5. User missing or inactive → `401` (session stays revoked).
6. Insert a new session in the same family, return a new access token and set the new
   cookie.

A failed refresh does **not** clear the cookie, because another tab may have just
replaced it with a valid one.

**Logout** `POST /api/v1/auth/logout` (cookie, Origin checked)
→ revokes the session for the cookie if it is still active, always clears the cookie,
returns `204`. Idempotent. Other devices' sessions are unaffected.

## CSRF and CORS

- Login, refresh and logout require an `Origin` header that exactly matches an entry in
  `CORS_ORIGINS`. A missing or foreign Origin gets `403` before anything else happens.
  Browsers always send `Origin` on POST and pages can't forge it, so this blocks
  cross-site requests even though the browser would attach the cookie. `SameSite=Lax`
  is a second layer.
- CORS allows credentials only for the origins in `CORS_ORIGINS`. Wildcards are rejected
  at startup.
- Register isn't cookie-related and has no Origin check.
- `/me` and future protected endpoints use the bearer header, which browsers never attach
  automatically, so they aren't exposed to CSRF.

## Frontend behaviour

- **Page load:** `restoreSession()` calls `/auth/refresh`, then `/auth/me`. Failure →
  login screen. The call is de-duplicated, so React StrictMode's double effect still makes
  one request.
- **Protected requests** go through `authFetch`. On `401` it refreshes once and retries
  once. If the refresh fails, the app returns to the logged-out state. There is no retry
  loop.
- **Refresh concurrency:** a single in-flight refresh promise per tab, serialized across
  tabs with the Web Locks API (`navigator.locks`). Without that, two tabs refreshing with
  the same cookie at the same moment would trigger reuse detection and log both out.
  Concurrent callers *join* the outstanding request rather than starting a second one,
  because every refresh rotates the cookie and a redundant call would look like reuse.
  Two guards keep a stale response from overwriting newer state: a refresh result is
  stored only if it is non-null (so a failure can't clear a token a newer login or
  refresh just installed), and only if no logout happened while it was in flight (a
  session "epoch" counter), so a late success can't resurrect a session the user has left.
  A failed refresh is still reported to the caller, which is what moves the app to the
  logged-out state — it just no longer destroys valid state on the way.
- **Cross-tab logout:** `logout()` posts a single `"logout"` string on a
  `BroadcastChannel` (`ai-study-companion:auth`). Other tabs drop their in-memory access
  token and switch to the logged-out state at once, instead of waiting for their access
  token to expire. **No token, user record or other sensitive value is ever put on the
  channel** — the signal carries no payload, because any tab on the origin could listen.
  A receiving tab only tears down local state: it does not re-broadcast and does not call
  `/auth/logout`, so there is no message loop and no duplicate revocation (the server
  session is shared and the originating tab already revoked it). Where
  `BroadcastChannel` is missing (older Safari, SSR, tests) the listener is a no-op and
  behaviour falls back to the previous expiry-based convergence.
- **Logout failures are not hidden:** the access token and other tabs are cleared
  regardless, but if the `/auth/logout` request itself fails the error is rethrown and
  the user is told the device is signed out while the server session may still be active.
  The UI never reports a server-side revocation that didn't happen.
  The message is held by `AuthProvider` (`logoutWarning`) and rendered by `AuthScreen`,
  **not** by the account panel: clearing the local session immediately switches the app to
  the logged-out view, which unmounts that panel before it could render anything. The
  panel keeps a local error only for the case where it stays mounted. The warning is
  cleared on the next login.
- **Registration** switches to the login form with the email filled in; the user then
  logs in.
- `VITE_API_BASE_URL` (see `frontend/.env.example`) sets the API location. Default:
  `http://localhost:8020/api/v1`.

## Configuration

All settings are in `backend/.env.example`:

| Variable | Default | Notes |
|---|---|---|
| `JWT_SECRET_KEY` | none (required) | ≥ 32 chars; generate with `python -c "import secrets; print(secrets.token_urlsafe(48))"` |
| `JWT_ALGORITHM` | `HS256` | `HS256`, `HS384` or `HS512` |
| `JWT_ISSUER` | `ai-study-companion` | |
| `ACCESS_TOKEN_EXPIRE_MINUTES` | `15` | |
| `REFRESH_TOKEN_EXPIRE_DAYS` | `7` | |
| `REFRESH_COOKIE_NAME` | `refresh_token` | |
| `REFRESH_COOKIE_SECURE` | `true` | `false` only with `ENVIRONMENT=development` |
| `CORS_ORIGINS` | `http://localhost:5173` | comma-separated exact origins |

## Local development

```bash
# backend/.env needs JWT_SECRET_KEY (see above) in addition to the database settings
cd backend && alembic upgrade head && uvicorn app.main:app --reload --port 8020
cd frontend && npm run dev   # http://localhost:5173
```

Open the frontend at `http://localhost:5173`, not `127.0.0.1:5173`. The two host names
are different sites, so the cookie would be treated as cross-site and the Origin check
would fail.

Trying the API with curl (the Origin header is required for login/refresh/logout):

```bash
API=http://localhost:8020/api/v1/auth
ORIGIN='Origin: http://localhost:5173'

curl -s -H 'Content-Type: application/json' \
  -d '{"name":"Ada","email":"ada@example.com","password":"a-long-password"}' $API/register

curl -s -c cookies.txt -H "$ORIGIN" -H 'Content-Type: application/json' \
  -d '{"email":"ada@example.com","password":"a-long-password"}' $API/login   # → access_token

curl -s -H "Authorization: Bearer <access_token>" $API/me
curl -s -b cookies.txt -c cookies.txt -H "$ORIGIN" -X POST $API/refresh      # rotates the cookie
curl -s -b cookies.txt -c cookies.txt -H "$ORIGIN" -X POST $API/logout -i    # 204
```

The Swagger UI at `/docs` sends `Origin: http://localhost:8020`. To use login there, add
that origin to `CORS_ORIGINS` locally. For `/me`, paste an access token into "Authorize".

## Tests

See [testing.md](testing.md) for the full test architecture. For authentication
specifically:

- `pytest`: unit tests, no database (`tests/core/test_security.py`,
  `tests/core/test_config.py`, `tests/api/test_auth_guards.py`).
- `pytest -m integration`: creates a temporary `<POSTGRES_DB>_test` database, applies
  the Alembic migrations, runs the API, service, constraint and migration tests, and drops
  the database. The development database isn't touched. The database user needs
  `CREATEDB`; the Docker Compose user is a superuser.
- Tests always use a fixed test-only JWT secret and production cookie flags, regardless
  of `backend/.env`.
- `npm test` (in `frontend/`): Vitest + jsdom. Nine regression tests pin the session
  client's cross-tab logout, refresh de-duplication, stale-response handling, bounded 401
  retry and session restore, plus an assertion that no token reaches Web Storage.
  Component tests cover login validation and the logout loading/error states.
- `npm run test:e2e` (in `frontend/`): Playwright/Chromium against a real backend on an
  isolated `<POSTGRES_DB>_e2e` database with a per-run signing secret. Covers
  registration, login, invalid credentials, reload restore, logout, the logged-out state,
  cross-tab logout with two real tabs, refresh behaviour, and a mobile viewport.

## Required before deployment

These are **not** implemented and are deliberately out of scope for Phase 2. They are
blocking work for any internet-facing deployment, not optional polish.

| # | Work | Why it blocks deployment |
|---|---|---|
| 1 | **Rate limiting on login and the other auth endpoints** | Nothing currently limits password attempts. Argon2id makes each guess expensive, but an unthrottled `/auth/login` still allows online brute force and credential stuffing, and the cost becomes a CPU-exhaustion vector. Needs per-IP and per-account limits plus lockout/backoff, at the app or reverse proxy. |
| 2 | **Cleanup of expired and revoked `refresh_sessions` rows** | Rows are never deleted, so the table grows without bound and keeps hashes of long-dead sessions. Needs a scheduled delete of rows that are expired or revoked beyond a retention window. |
| 3 | **Registration email-enumeration review** | `POST /auth/register` returns `409` for an address that already exists, which confirms whether someone has an account. Login is already constant-answer. Decide whether to keep the `409` (accepting the disclosure) or move to a neutral response plus email verification, and write the decision down. |
| 4 | **Refresh-session lifetime review** | The 7-day expiry is renewed on every refresh (sliding), so an active client never has to log in again and there is no absolute session age. Decide on an absolute cap and an idle timeout before real users rely on it. |

## Known limitations

- **Registration reveals whether an email is registered** (`409`) — see item 3 above.
  Login doesn't reveal it.
- **No email verification, password reset, password change or "log out everywhere"**.
- **Sliding refresh lifetime** with no absolute maximum session age — see item 4 above.
- **Access tokens can't be revoked.** After logout or deactivation, an already-issued
  access token stays valid until it expires (≤ 15 minutes). Deactivated users are still
  rejected immediately, because `get_current_user` reloads the user on every request.
  This also bounds cross-tab logout: other tabs stop using their token at once, but a
  copy already sent elsewhere remains valid until expiry.
- **Reuse detection can log out a legitimate user** if a refresh response is lost on the
  network and the client retries with the old token, or in browsers without Web Locks
  when two tabs refresh at the same instant. The user just logs in again.
- **Cross-tab logout needs `BroadcastChannel`.** Without it (older Safari) other tabs
  stay logged in until their access token expires and the refresh fails, as before.
  Tabs on a *different* browser profile or device are never notified; that is
  "log out everywhere", which doesn't exist yet.
- **Frontend tests are Chromium-only end-to-end and have no coverage gate.** The
  session client, the forms and the browser flows are covered by committed suites
  (see [testing.md](testing.md)), but Firefox and WebKit are not exercised, there is no
  coverage threshold, and nothing runs in CI yet.
- **Single signing key, no rotation** (`kid`) support yet.
