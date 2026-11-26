import { createContext } from 'react'
import type { User } from './types'

export type AuthState =
  | { status: 'loading'; user: null }
  | { status: 'unauthenticated'; user: null }
  | { status: 'authenticated'; user: User }

export type AuthContextValue = AuthState & {
  login: (email: string, password: string) => Promise<void>
  register: (name: string, email: string, password: string) => Promise<User>
  logout: () => Promise<void>
  /**
   * Set when the last logout cleared this device but could not reach the server, so the
   * server session may still be active. Held here rather than in the account panel,
   * because ending the session unmounts that panel before it could render anything.
   */
  logoutWarning: string | null
}

export const AuthContext = createContext<AuthContextValue | null>(null)
