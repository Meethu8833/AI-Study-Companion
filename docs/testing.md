# Testing

Four suites, each with its own scope and its own cost. Nothing here needs network access
to a third party, and no suite reads or writes development data.

| Suite | Command (from) | Needs | Covers |
|---|---|---|---|
| Backend unit | `pytest` (`backend/`) | nothing | security primitives, settings, route guards |
| Backend integration | `pytest -m integration` (`backend/`) | PostgreSQL, `backend/.env` | auth API, service, models, migrations |
| Frontend unit + component | `npm test` (`frontend/`) | nothing | session client, forms, logout reporting |
| Frontend end-to-end | `npm run test:e2e` (`frontend/`) | PostgreSQL, `backend/.env`, Chromium | real browser against a real backend |

## Backend

See [database.md](database.md) and [authentication.md](authentication.md). In short:
`pyproject.toml` excludes `integration`-marked tests by default, so `pytest` works on a
fresh clone with no database. `pytest -m integration` builds a temporary
`<POSTGRES_DB>_test` database from the Alembic migrations, truncates between tests and
drops it at the end (D-009, D-018).

## Frontend unit and component tests

Runner: **Vitest** in a **jsdom** environment, configured in `frontend/vitest.config.ts`
(kept separate from `vite.config.ts` so the app build never loads test config).
Components are driven through **React Testing Library** and
**`@testing-library/user-event`**, which dispatch real DOM events rather than calling
props directly.

```
frontend/tests/
  setup.ts                 unmounts React trees between tests
  support/
    browser-doubles.ts     BroadcastChannel and Web Locks stand-ins
    fake-api.ts            scripted fetch double; records every request
    tabs.ts                loads src/auth/session.ts as independent "tabs"
    render-with-auth.tsx    renders a component inside a stub auth context
  unit/                    the session client (no React)
  components/              forms and panels
  e2e/                     Playwright only; excluded from Vitest
```

Two details are worth knowing:

- **A module instance is a tab.** `src/auth/session.ts` deliberately keeps the access
  token and in-flight promises in module scope (D-014: never in Web Storage), so
  `vi.resetModules()` plus a dynamic import yields a second, independent "tab" in the same
  process. That is how cross-tab logout is tested without a browser.
- **No sleeps.** Responses that need to stay open are held with an explicit `deferred()`
  and released by the test. There are no timing-based assertions, so the suite is
  deterministic.

### What the regression tests pin down

These started as throwaway scripts during the Phase 2 review and are now permanent. Each
one corresponds to behaviour that was, or easily could be, wrong.

| # | Test | Why it exists |
|---|---|---|
| 1 | Cross-tab logout ends the other tab's session | D-019. Without it other tabs stay "logged in" for up to 15 minutes |
| 2 | The receiving tab makes no second `/auth/logout` call | A duplicate revocation is a wasted request and a race |
| 3 | Missing `BroadcastChannel` degrades to a no-op | Older Safari; logout must still work locally |
| 4 | A failed logout rejects but still clears local state | The UI must not claim a revocation that did not happen |
| 5 | Concurrent callers share one in-flight refresh | A second rotation looks like token theft to the server (D-014) |
| 6 | A failed refresh never clears a newer valid token | D-020. The old code assigned the result unconditionally |
| 7 | `authFetch` refreshes once and retries once on 401 | Bounded: no refresh loop, and a 401 after a good refresh is not a dead session |
| 8 | A refresh resolving after logout is discarded | D-020. A late success must not resurrect an abandoned session |
| 9 | `restoreSession()` de-duplicates concurrent callers | React StrictMode runs the mount effect twice; one rotation must be enough |

Plus: tokens never reach `localStorage`, `sessionStorage` or `document.cookie`; the
refresh request carries the cookie and no `Authorization` header; and the client works
without the Web Locks API.

Component tests cover login validation (missing fields, malformed email, trimming,
server-error display, password clearing, the post-registration notice) and the logout
loading and error states, including the real `App` + `AuthProvider` wiring.

## Frontend end-to-end tests

Runner: **Playwright**, Chromium only (`frontend/playwright.config.ts`). Two projects: a
desktop one and a `mobile-chrome` one (Pixel 7) that runs only `mobile.spec.ts`.

Install the browser once per machine — it is a ~130 MB download that npm does not fetch
for you:

```bash
cd frontend && npx playwright install chromium
```

### Isolation

`tests/e2e/global-setup.ts` runs before any test and, on teardown, undoes everything:

1. Reads **only** the PostgreSQL settings out of `backend/.env`.
2. Drops and recreates `<POSTGRES_DB>_e2e`, then applies the Alembic migrations to it.
3. Starts `uvicorn` on port **8021** against that database, with a **freshly generated
   `JWT_SECRET_KEY`** for the run. The real secret from `backend/.env` is never used.
4. `vite preview` serves the production build on port **5174**, pointed at port 8021.
5. On teardown the backend is stopped and the `_e2e` database is dropped.

Ports 8021 and 5174 are not the development ports (8020, 5173), so a running
`npm run dev` or `uvicorn` is never used by accident. Override with `E2E_API_PORT` and
`E2E_WEB_PORT`.

**Development data is never touched.** The development database is connected to only to
issue `CREATE`/`DROP DATABASE` for the `_e2e` one; no table in it is read or written.

### Secrets in artifacts

Traces and screenshots are kept on failure only, under `frontend/test-results/`, which is
git-ignored. They are safe to keep because every test account is created in the test with a
generated address (`@example.com`, the IANA documentation domain) and a random per-call
password, and the signing secret exists only in the test process's environment. No real
credential can appear in a trace, a screenshot or a log.

### Scenarios

| Spec | Scenarios |
|---|---|
| `auth.spec.ts` | registration; duplicate address refused; login; invalid credentials (same message for wrong password and unknown address); session restored after reload; session shared with a new tab; logout; logged-out state has no account data and `/auth/me` is 401; tokens absent from Web Storage and the cookie is `HttpOnly`/`Lax`/path-scoped; empty-form validation; a logout the server never received is reported |
| `cross-tab.spec.ts` | logout in one real tab logs out a second real tab in the same context, with no second `/auth/logout`, and the revoked cookie does not come back on reload; logging in again does not disturb the other tab |
| `concurrent-refresh.spec.ts` | one page load performs exactly one refresh rotation; four reloads in a row keep the session; two tabs restoring simultaneously both end up signed in |
| `mobile.spec.ts` | Pixel 7 viewport: fields and the submit button meet a 40 px touch target and do not overflow; the page does not scroll horizontally; register-and-log-in works; a validation error is in the viewport |

### Avoiding flakiness

`retries: 0` and `workers: 1`. A retry would hide exactly the kind of race these tests
exist to catch, and parallel workers would share one database and one backend. There are no
`waitForTimeout` calls: every wait is an assertion on observable state, which Playwright
retries until it holds or times out.

## Limitations

- **No frontend coverage gate.** `@vitest/coverage-v8` is not installed and no threshold
  is enforced; coverage is judged by reading the tests.
- **Chromium only.** Firefox and WebKit are a `projects` entry plus another
  `npx playwright install`, deliberately not done yet.
- **`@testing-library/jest-dom` is not used.** Every recent version declares Node >= 22
  while this project targets Node 20.19+, so assertions use Vitest's `expect` with
  Testing Library queries (which throw when an element is missing) instead of its custom
  matchers.
- **The mobile checks are usability sanity checks, not visual regression.** No screenshot
  comparison is in place.
- **The end-to-end run needs the backend virtualenv** at `backend/.venv` and a reachable
  PostgreSQL. It is not runnable on a machine that has only the frontend.
- **No CI pipeline yet.** Every suite is run by hand; wiring them into CI is listed under
  "Later" in [roadmap.md](roadmap.md).
- **Rate limiting is untested because it does not exist** — see "Required before
  deployment" in [authentication.md](authentication.md).
