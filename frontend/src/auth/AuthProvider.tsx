import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { AuthContext, type AuthContextValue, type AuthState } from './AuthContext'
import * as session from './session'

export const LOGOUT_SERVER_UNREACHABLE =
  "Signed out on this device, but the server couldn't be reached to end the session. It may still be active."

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: 'loading', user: null })
  const [logoutWarning, setLogoutWarning] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    session.restoreSession().then((user) => {
      if (!active) return
      setState(user ? { status: 'authenticated', user } : { status: 'unauthenticated', user: null })
    })
    // Fires when a refresh fails here, or when another tab logs out.
    const unsubscribe = session.onSessionEnded(() => {
      if (active) setState({ status: 'unauthenticated', user: null })
    })
    const stopCrossTabSync = session.startCrossTabSync()
    return () => {
      active = false
      unsubscribe()
      stopCrossTabSync()
    }
  }, [])

  const login = useCallback(async (email: string, password: string) => {
    setLogoutWarning(null)
    const user = await session.login(email, password)
    setState({ status: 'authenticated', user })
  }, [])

  /**
   * `session.logout()` always clears local state and notifies the session listener, which
   * moves this tab to `unauthenticated`. It rethrows when the server request failed.
   *
   * The warning is recorded here, not in the account panel: ending the session unmounts
   * that panel immediately, so a message held in its state would never be rendered. The
   * error is still rethrown, so the caller can keep its own busy/error handling.
   */
  const logout = useCallback(async () => {
    setLogoutWarning(null)
    try {
      await session.logout()
    } catch (error) {
      setLogoutWarning(LOGOUT_SERVER_UNREACHABLE)
      throw error
    }
  }, [])

  const value = useMemo<AuthContextValue>(
    () => ({
      ...state,
      login,
      register: session.register,
      logout,
      logoutWarning,
    }),
    [state, login, logout, logoutWarning],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
