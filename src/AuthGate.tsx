import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import type { Session } from '@supabase/supabase-js'
import { supabase } from './auth'
import './AuthGate.css'

export default function AuthGate({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [isLoading, setIsLoading] = useState(Boolean(supabase))
  const [isSignUp, setIsSignUp] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)

  useEffect(() => {
    if (!supabase) {
      return
    }

    let active = true
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (active) {
        setSession(nextSession)
        setIsLoading(false)
      }
    })
    void supabase.auth.getSession().then(({ data, error: sessionError }) => {
      if (active) {
        if (sessionError) {
          setError(sessionError.message)
        }
        setSession(data.session)
        setIsLoading(false)
      }
    })

    return () => {
      active = false
      subscription.unsubscribe()
    }
  }, [])

  if (!supabase) {
    if (import.meta.env.PROD) {
      return (
        <main className="auth-page">
          <section className="auth-card" role="alert">
            <h1>Sign-in is not configured</h1>
            <p>Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in the frontend deployment environment, then rebuild the site.</p>
          </section>
        </main>
      )
    }
    return children
  }

  async function signOut() {
    setError('')
    const { error: signOutError } = await supabase.auth.signOut()
    if (signOutError) {
      setError(signOutError.message)
      return
    }
    window.sessionStorage.removeItem('aivc-session-id')
  }

  async function submitCredentials(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    setIsSubmitting(true)
    try {
      const result = isSignUp
        ? await supabase.auth.signUp({ email, password })
        : await supabase.auth.signInWithPassword({ email, password })
      if (result.error) {
        throw result.error
      }
      if (isSignUp && !result.data.session) {
        setError('Check your email to confirm your account, then sign in.')
      }
    } catch (authError) {
      setError(authError instanceof Error ? authError.message : 'Authentication failed.')
    } finally {
      setIsSubmitting(false)
    }
  }

  if (isLoading) {
    return <main className="auth-page"><p>Checking your sign-in…</p></main>
  }

  if (!session) {
    return (
      <main className="auth-page">
        <form className="auth-card" onSubmit={submitCredentials}>
          <div className="auth-brand"><span className="brand-mark">✦</span><strong>Academia AI Voice Co-Pilot</strong></div>
          <h1>{isSignUp ? 'Create your account' : 'Sign in'}</h1>
          <p>Sign in to access your private co-pilot workspace.</p>
          <label htmlFor="auth-email">Email</label>
          <input
            id="auth-email"
            autoComplete="email"
            type="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
          <label htmlFor="auth-password">Password</label>
          <input
            id="auth-password"
            autoComplete={isSignUp ? 'new-password' : 'current-password'}
            type="password"
            minLength={8}
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          {error && <p className="auth-error" role="alert">{error}</p>}
          <button type="submit" disabled={isSubmitting}>
            {isSubmitting ? 'Please wait…' : isSignUp ? 'Create account' : 'Sign in'}
          </button>
          <button
            className="auth-switch"
            type="button"
            onClick={() => {
              setIsSignUp((current) => !current)
              setError('')
            }}
          >
            {isSignUp ? 'Already have an account? Sign in' : 'New here? Create an account'}
          </button>
        </form>
      </main>
    )
  }

  return (
    <>
      <div className="auth-session-bar">
        <span>{session.user.email}</span>
        {error && <span role="alert">{error}</span>}
        <button type="button" onClick={() => void signOut()}>Sign out</button>
      </div>
      {children}
    </>
  )
}
