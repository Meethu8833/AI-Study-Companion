/**
 * Login form: client-side validation and server-error reporting.
 *
 * The form is rendered inside a stub auth context, so these tests describe the form's own
 * behaviour and never touch the network.
 */
import { describe, expect, it, vi } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ApiError } from '../../src/api/http'
import { LoginForm } from '../../src/components/LoginForm'
import { renderWithAuth } from '../support/render-with-auth'

describe('LoginForm validation', () => {
  it('reports both missing fields and does not call the server', async () => {
    const login = vi.fn()
    renderWithAuth(<LoginForm />, { login })

    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))

    expect(screen.getByText('Email is required.')).toBeTruthy()
    expect(screen.getByText('Password is required.')).toBeTruthy()
    expect(login).not.toHaveBeenCalled()
  })

  it('rejects a malformed email before submitting', async () => {
    const login = vi.fn()
    renderWithAuth(<LoginForm />, { login })

    await userEvent.type(screen.getByLabelText('Email'), 'ada@nope')
    await userEvent.type(screen.getByLabelText('Password'), 'correct-horse-battery')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))

    expect(screen.getByText('Enter a valid email address.')).toBeTruthy()
    expect(login).not.toHaveBeenCalled()
    // The field is marked for assistive technology, not only coloured.
    expect(screen.getByLabelText('Email').getAttribute('aria-invalid')).toBe('true')
  })

  it('submits a trimmed email and the password as typed', async () => {
    const login = vi.fn().mockResolvedValue(undefined)
    renderWithAuth(<LoginForm />, { login })

    await userEvent.type(screen.getByLabelText('Email'), '  ada@example.test  ')
    await userEvent.type(screen.getByLabelText('Password'), ' pass word ')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))

    expect(login).toHaveBeenCalledWith('ada@example.test', ' pass word ')
  })

  it('shows the server message and clears the password after a rejected login', async () => {
    const login = vi.fn().mockRejectedValue(new ApiError(401, 'Incorrect email or password.'))
    renderWithAuth(<LoginForm />, { login })

    await userEvent.type(screen.getByLabelText('Email'), 'ada@example.test')
    await userEvent.type(screen.getByLabelText('Password'), 'wrong-password')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Incorrect email or password.')
    // The password field is emptied so a wrong value isn't resubmitted by accident.
    expect(screen.getByLabelText('Password')).toHaveProperty('value', '')
    // The button is usable again, rather than stuck in its busy state.
    expect(screen.getByRole('button', { name: 'Log in' })).toHaveProperty('disabled', false)
  })

  it('does not reveal the password in the DOM as readable text', async () => {
    renderWithAuth(<LoginForm />, { login: vi.fn() })
    await userEvent.type(screen.getByLabelText('Password'), 'correct-horse-battery')

    expect(screen.getByLabelText('Password').getAttribute('type')).toBe('password')
    expect(document.body.textContent).not.toContain('correct-horse-battery')
  })

  it('shows the post-registration notice until an error replaces it', async () => {
    const login = vi.fn().mockRejectedValue(new ApiError(401, 'Incorrect email or password.'))
    renderWithAuth(<LoginForm initialEmail="ada@example.test" notice="Account created. Please log in." />, {
      login,
    })

    expect(screen.getByRole('status').textContent).toBe('Account created. Please log in.')
    expect(screen.getByLabelText('Email')).toHaveProperty('value', 'ada@example.test')

    await userEvent.type(screen.getByLabelText('Password'), 'wrong-password')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))

    await screen.findByRole('alert')
    expect(screen.queryByRole('status')).toBeNull()
  })
})
