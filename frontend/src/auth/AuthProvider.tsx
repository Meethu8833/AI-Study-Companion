import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { AuthContext, type AuthContextValue, type AuthState } from './AuthContext'
import * as session from './session'

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: 'loading', user: null })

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
    const user = await session.login(email, password)
    setState({ status: 'authenticated', user })
  }, [])

  /**
   * `session.logout()` always clears local state and notifies the session listener, which
   * moves this tab to `unauthenticated`. It rethrows when the server request failed, so the
   * caller can say that the server session may still be active instead of claiming success.
   */
  const logout = useCallback(async () => {
    await session.logout()
  }, [])

  const value = useMemo<AuthContextValue>(
    () => ({ ...state, login, register: session.register, logout }),
    [state, login, logout],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
