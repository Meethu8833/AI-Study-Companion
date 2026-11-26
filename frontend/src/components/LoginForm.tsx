import { useState, type FormEvent } from 'react'
import { ApiError } from '../api/http'
import { useAuth } from '../auth/useAuth'
import { FormAlert, FormField, SubmitButton } from './FormField'
import { validateEmail, withoutEmpty, type FieldErrors } from './validation'

type LoginFormProps = {
  initialEmail?: string
  notice?: string
}

export function LoginForm({ initialEmail = '', notice }: LoginFormProps) {
  const { login } = useAuth()
  const [email, setEmail] = useState(initialEmail)
  const [password, setPassword] = useState('')
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const errors = withoutEmpty({
      email: validateEmail(email),
      password: password ? undefined : 'Password is required.',
    })
    setFieldErrors(errors)
    setFormError(null)
    if (Object.keys(errors).length > 0) return

    setBusy(true)
    try {
      await login(email.trim(), password)
      // On success the provider switches the app to the authenticated view.
    } catch (error) {
      setFormError(error instanceof ApiError ? error.message : 'Something went wrong. Please try again.')
      setPassword('')
      setBusy(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-4">
      {notice && !formError ? <FormAlert tone="success">{notice}</FormAlert> : null}
      {formError ? <FormAlert tone="error">{formError}</FormAlert> : null}
      <FormField
        id="email"
        label="Email"
        type="email"
        autoComplete="email"
        value={email}
        onChange={(event) => setEmail(event.target.value)}
        error={fieldErrors.email}
        disabled={busy}
      />
      <FormField
        id="password"
        label="Password"
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        error={fieldErrors.password}
        disabled={busy}
      />
      <SubmitButton busy={busy} label="Log in" busyLabel="Logging in…" />
    </form>
  )
}
