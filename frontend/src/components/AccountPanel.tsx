import { useEffect, useRef, useState } from 'react'
import type { User } from '../auth/types'
import { useAuth } from '../auth/useAuth'

export function AccountPanel({ user }: { user: User }) {
  const { logout } = useAuth()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  async function handleLogout() {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await logout()
    } catch {
      // The access token is gone either way, but the server session may still be active.
      if (mounted.current) {
        setError("Signed out on this device, but the server couldn't be reached to end the session.")
      }
    } finally {
      // On success this component usually unmounts; if it is still mounted, don't leave it busy.
      if (mounted.current) setBusy(false)
    }
  }

  return (
    <section className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
      <p className="text-sm text-slate-500">Signed in as</p>
      <p className="mt-1 break-words text-xl font-semibold">{user.name}</p>
      <p className="break-all text-slate-600">{user.email}</p>
      <button
        type="button"
        onClick={handleLogout}
        disabled={busy}
        className="mt-6 w-full rounded-lg border border-slate-300 px-4 py-2.5 font-semibold text-slate-700 transition hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300 disabled:cursor-not-allowed disabled:opacity-70"
      >
        {busy ? 'Logging out…' : 'Log out'}
      </button>
      {error ? (
        <p role="alert" className="mt-3 text-sm text-amber-700">
          {error}
        </p>
      ) : null}
    </section>
  )
}
