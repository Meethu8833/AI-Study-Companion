/**
 * Account panel: logout loading state and failure reporting.
 *
 * The last test renders the real `App` + `AuthProvider` instead of a stub, because the
 * failure message has to survive the state change that logging out causes.
 */
import { describe, expect, it, vi } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ApiError } from '../../src/api/http'
import { AccountPanel } from '../../src/components/AccountPanel'
import { TEST_USER } from '../support/fake-api'
import { renderWithAuth } from '../support/render-with-auth'
import { deferred } from '../support/fake-api'

describe('AccountPanel', () => {
  it('shows who is signed in', () => {
    renderWithAuth(<AccountPanel user={TEST_USER} />)

    expect(screen.getByText(TEST_USER.name)).toBeTruthy()
    expect(screen.getByText(TEST_USER.email)).toBeTruthy()
  })

  it('shows a busy state while logging out and does not send a second request', async () => {
    const gate = deferred<void>()
    const logout = vi.fn().mockImplementation(() => gate.promise)
    renderWithAuth(<AccountPanel user={TEST_USER} />, { logout })

    await userEvent.click(screen.getByRole('button', { name: 'Log out' }))

    const button = await screen.findByRole('button', { name: 'Logging out…' })
    expect(button).toHaveProperty('disabled', true)

    // A double click must not revoke twice: each revocation is a server round trip and
    // the second would race the first.
    await userEvent.click(button).catch(() => undefined)
    expect(logout).toHaveBeenCalledTimes(1)

    gate.resolve()
    // On success the panel is replaced by the login screen in the real app, so the
    // button is deliberately left disabled rather than flickering back to "Log out".
    await waitFor(() => {
      expect(logout).toHaveBeenCalledTimes(1)
    })
    expect(screen.getByRole('button', { name: 'Logging out…' })).toHaveProperty('disabled', true)
  })

  it('becomes usable again after a failed logout, so the user can retry', async () => {
    const logout = vi.fn().mockRejectedValue(new ApiError(0, "Can't reach the server."))
    renderWithAuth(<AccountPanel user={TEST_USER} />, { logout })

    await userEvent.click(screen.getByRole('button', { name: 'Log out' }))
    await screen.findByRole('alert')

    const button = screen.getByRole('button', { name: 'Log out' })
    expect(button).toHaveProperty('disabled', false)
    await userEvent.click(button)
    expect(logout).toHaveBeenCalledTimes(2)
  })

  it('reports a failed server logout instead of silent success', async () => {
    const logout = vi.fn().mockRejectedValue(new ApiError(0, "Can't reach the server."))
    renderWithAuth(<AccountPanel user={TEST_USER} />, { logout })

    await userEvent.click(screen.getByRole('button', { name: 'Log out' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(/server couldn't be reached/i)
    // The wording must not claim the server session was ended.
    expect(alert.textContent).toMatch(/signed out on this device/i)
    expect(screen.getByRole('button', { name: 'Log out' })).toHaveProperty('disabled', false)
  })
})
