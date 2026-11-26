import { useState } from 'react'
import { useAuth } from '../auth/useAuth'
import { FormAlert } from './FormField'
import { LoginForm } from './LoginForm'
import { RegisterForm } from './RegisterForm'

type Mode = { view: 'login'; email?: string; notice?: string } | { view: 'register' }

export function AuthScreen() {
  const { logoutWarning } = useAuth()
  const [mode, setMode] = useState<Mode>({ view: 'login' })
  const isLogin = mode.view === 'login'

  return (
    <section className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
      {/* A logout that cleared this device but never reached the server is reported here,
          because the account panel has already unmounted by the time that is known. */}
      {logoutWarning ? (
        <div className="mb-4">
          <FormAlert tone="warning">{logoutWarning}</FormAlert>
        </div>
      ) : null}
      <h2 className="text-xl font-semibold">{isLogin ? 'Log in' : 'Create your account'}</h2>
      <p className="mt-1 text-sm text-slate-500">
        {isLogin ? 'Welcome back. Log in to continue studying.' : 'It only takes a moment.'}
      </p>

      <div className="mt-6">
        {mode.view === 'login' ? (
          // Keyed so a fresh form (with the prefilled email) mounts after registration.
          <LoginForm key={mode.email ?? ''} initialEmail={mode.email} notice={mode.notice} />
        ) : (
          <RegisterForm
            onRegistered={(email) =>
              setMode({ view: 'login', email, notice: 'Account created. Please log in.' })
            }
          />
        )}
      </div>

      <p className="mt-6 text-center text-sm text-slate-600">
        {isLogin ? "Don't have an account?" : 'Already have an account?'}{' '}
        <button
          type="button"
          onClick={() => setMode(isLogin ? { view: 'register' } : { view: 'login' })}
          className="font-medium text-indigo-600 hover:text-indigo-500 focus:outline-none focus-visible:underline"
        >
          {isLogin ? 'Create one' : 'Log in'}
        </button>
      </p>
    </section>
  )
}
