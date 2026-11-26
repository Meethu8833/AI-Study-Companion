/**
 * Render a component inside a stub auth context.
 *
 * Component tests are about what the component does with the context it is given, so the
 * real `AuthProvider` (which would start a refresh on mount) is deliberately not used.
 */
import type { ReactElement } from 'react'
import { render, type RenderResult } from '@testing-library/react'
import { vi } from 'vitest'
import { AuthContext, type AuthContextValue } from '../../src/auth/AuthContext'
import { TEST_USER } from './fake-api'

/**
 * A complete auth context. No `as` cast: if a field is added to `AuthContextValue` this
 * stops compiling, instead of silently handing components `undefined`.
 */
export function authContextStub(overrides: Partial<AuthContextValue> = {}): AuthContextValue {
  const base: AuthContextValue = {
    status: 'authenticated',
    user: TEST_USER,
    login: vi.fn().mockResolvedValue(undefined),
    register: vi.fn().mockResolvedValue(TEST_USER),
    logout: vi.fn().mockResolvedValue(undefined),
    logoutWarning: null,
  }
  // `status` and `user` are a discriminated pair, so they are overridden together.
  return { ...base, ...overrides } as AuthContextValue
}

export function renderWithAuth(ui: ReactElement, overrides: Partial<AuthContextValue> = {}): RenderResult {
  return render(<AuthContext.Provider value={authContextStub(overrides)}>{ui}</AuthContext.Provider>)
}
