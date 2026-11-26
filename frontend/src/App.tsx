import { useAuth } from './auth/useAuth'
import { AccountPanel } from './components/AccountPanel'
import { AuthScreen } from './components/AuthScreen'

function App() {
  const auth = useAuth()

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-slate-50 px-4 py-12 text-slate-900">
      <header className="mb-8 max-w-xl text-center">
        <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">AI Study Companion</h1>
        <p className="mt-4 text-lg text-slate-600">
          Upload your study PDFs and learn from them interactively with an AI tutor, quizzes, and
          flashcards.
        </p>
      </header>

      {auth.status === 'loading' ? (
        <p role="status" className="text-sm text-slate-500">
          Checking your session…
        </p>
      ) : auth.status === 'authenticated' ? (
        <AccountPanel user={auth.user} />
      ) : (
        <AuthScreen />
      )}
    </main>
  )
}

export default App
