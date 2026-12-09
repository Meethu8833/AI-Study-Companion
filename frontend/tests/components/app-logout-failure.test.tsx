/**
 * The failed-logout message in the real app, not against a stub context.
 *
 * `session.logout()` always ends the local session, even when the server request fails.
 * That moves `AuthProvider` to `unauthenticated`, which swaps `AccountPanel` for the login
 * screen. So the "couldn't reach the server" message has to be shown somewhere that
 * survives that swap, or the user is silently told nothing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from '../../src/App'
import { AuthProvider } from '../../src/auth/AuthProvider'
import { installBrowserDoubles } from '../support/browser-doubles'
import {
  emptyDocumentsResponse,
  errorResponse,
  installFakeApi,
  isDocumentsListing,
  jsonResponse,
  TEST_USER,
  tokenResponse,
  type FakeApi,
} from '../support/fake-api'

let restoreDoubles: () => void = () => {}
let api: FakeApi | null = null

afterEach(() => {
  api?.uninstall()
  api = null
  restoreDoubles()
  restoreDoubles = () => {}
})

describe('logout failure in the running app', () => {
  it('tells the user the server session may still be active', async () => {
    restoreDoubles = installBrowserDoubles()
    api = installFakeApi((request) => {
      // The signed-in app renders the document library, which loads on mount.
      if (isDocumentsListing(request.path)) return emptyDocumentsResponse()
      if (request.path === '/auth/refresh') return tokenResponse('access-token')
      if (request.path === '/auth/me') return jsonResponse(TEST_USER)
      if (request.path === '/auth/logout') throw new TypeError('Failed to fetch')
      return errorResponse(404, request.path)
    })

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    )

    // The session is restored from the refresh cookie first.
    await screen.findByText(TEST_USER.email)

    await userEvent.click(screen.getByRole('button', { name: 'Log out' }))

    // The app does return to the logged-out state: no usable token is kept.
    await screen.findByRole('button', { name: 'Log in' })

    // ...and the user is told that the server was not reached, so they know the session
    // may still be live elsewhere and can log out again later.
    await waitFor(() => {
      const alerts = screen.getAllByRole('alert')
      expect(alerts.some((alert) => /server/i.test(alert.textContent ?? ''))).toBe(true)
    })
  })

  it('clears the warning once the user logs in again', async () => {
    restoreDoubles = installBrowserDoubles()
    let logoutShouldFail = true
    api = installFakeApi((request) => {
      // The signed-in app renders the document library, which loads on mount.
      if (isDocumentsListing(request.path)) return emptyDocumentsResponse()
      if (request.path === '/auth/refresh') return tokenResponse('access-token')
      if (request.path === '/auth/me') return jsonResponse(TEST_USER)
      if (request.path === '/auth/login') return tokenResponse('access-token')
      if (request.path === '/auth/logout') {
        if (logoutShouldFail) throw new TypeError('Failed to fetch')
        return new Response(null, { status: 204 })
      }
      return errorResponse(404, request.path)
    })

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    )
    await screen.findByText(TEST_USER.email)
    await userEvent.click(screen.getByRole('button', { name: 'Log out' }))
    await screen.findByRole('button', { name: 'Log in' })
    await waitFor(() => expect(screen.queryAllByRole('alert').length).toBeGreaterThan(0))

    logoutShouldFail = false
    await userEvent.type(screen.getByLabelText('Email'), TEST_USER.email)
    await userEvent.type(screen.getByLabelText('Password'), 'correct-horse-battery')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))

    // A stale warning from the previous session must not follow the user in.
    await screen.findByText(TEST_USER.email)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows no warning when the logout succeeds', async () => {
    restoreDoubles = installBrowserDoubles()
    api = installFakeApi((request) => {
      // The signed-in app renders the document library, which loads on mount.
      if (isDocumentsListing(request.path)) return emptyDocumentsResponse()
      if (request.path === '/auth/refresh') return tokenResponse('access-token')
      if (request.path === '/auth/me') return jsonResponse(TEST_USER)
      if (request.path === '/auth/logout') return new Response(null, { status: 204 })
      return errorResponse(404, request.path)
    })

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    )
    await screen.findByText(TEST_USER.email)
    await userEvent.click(screen.getByRole('button', { name: 'Log out' }))
    await screen.findByRole('button', { name: 'Log in' })

    expect(screen.queryByRole('alert')).toBeNull()
  })
})
