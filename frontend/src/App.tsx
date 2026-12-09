import { useAuth } from './auth/useAuth'
import { AccountPanel } from './components/AccountPanel'
import { AuthScreen } from './components/AuthScreen'
import { DocumentLibrary } from './components/documents/DocumentLibrary'

function App() {
  const auth = useAuth()
  const signedIn = auth.status === 'authenticated'

  return (
    <main
      className={`flex min-h-screen flex-col items-center bg-slate-50 px-4 py-12 text-slate-900 ${
        // Signed out there is one small card, so it is centred. Signed in the page is a
        // document library that grows, so it starts at the top instead of jumping around.
        signedIn ? 'justify-start' : 'justify-center'
      }`}
    >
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
      ) : signedIn ? (
        <div className="flex w-full max-w-4xl flex-col items-center gap-8">
          <DocumentLibrary />
          <AccountPanel user={auth.user} />
        </div>
      ) : (
        <AuthScreen />
      )}
    </main>
  )
}

export default App
