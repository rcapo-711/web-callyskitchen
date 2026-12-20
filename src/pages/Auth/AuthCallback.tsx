import React, { useEffect, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { AlertCircle, Loader2 } from 'lucide-react'
import { supabase, isSupabaseConfigured } from '../../lib/supabase'

const sanitizeRedirectPath = (path: string | null): string => {
  if (!path) return '/'
  if (path.startsWith('/') && !path.startsWith('//')) return path
  return '/'
}

export const AuthCallback: React.FC = () => {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  useEffect(() => {
    let mounted = true
    const redirectTarget = sanitizeRedirectPath(searchParams.get('redirect'))

    const handleCallback = async () => {
      // Check if provider returned an error in URL query or hash
      const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''))
      const oauthError =
        searchParams.get('error_description') ||
        searchParams.get('error') ||
        hashParams.get('error_description') ||
        hashParams.get('error')

      if (oauthError) {
        if (mounted) {
          setErrorMessage(
            oauthError.includes('access_denied')
              ? 'Login dengan Google dibatalkan.'
              : `Gagal login dengan Google: ${decodeURIComponent(oauthError.replace(/\+/g, ' '))}`
          )
        }
        return
      }

      if (!isSupabaseConfigured()) {
        if (mounted) {
          setErrorMessage('Supabase belum dikonfigurasi pada environment ini.')
        }
        return
      }

      try {
        // Exchange authorization code if present (PKCE flow)
        const code = searchParams.get('code')
        if (code) {
          const { data: existingSession } = await supabase.auth.getSession()
          if (!existingSession.session) {
            const { error: exchangeError } = await supabase.auth.exchangeCodeForSession(code)
            if (exchangeError) {
              throw exchangeError
            }
          }
        }

        // Confirm active session
        const { data: { session }, error: sessionError } = await supabase.auth.getSession()
        if (sessionError) throw sessionError

        if (session?.user && mounted) {
          navigate(redirectTarget, { replace: true })
          return
        }

        // Fallback: wait briefly for auth state listener if hash tokens are being parsed
        const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, nextSession) => {
          if (nextSession?.user && mounted) {
            subscription.unsubscribe()
            navigate(redirectTarget, { replace: true })
          }
        })

        setTimeout(() => {
          subscription.unsubscribe()
          if (mounted) {
            setErrorMessage('Sesi login Google tidak ditemukan. Silakan coba masuk kembali.')
          }
        }, 6000)
      } catch (err) {
        if (mounted) {
          setErrorMessage(
            (err as Error).message || 'Terjadi kesalahan saat menyelesaikan login Google.'
          )
        }
      }
    }

    handleCallback()

    return () => {
      mounted = false
    }
  }, [navigate, searchParams])

  return (
    <div className="max-w-md mx-auto px-4 py-16 sm:py-24">
      <div className="bg-white rounded-3xl p-8 border border-cream-300 shadow-xl text-center space-y-4">
        {errorMessage ? (
          <>
            <div className="w-14 h-14 rounded-2xl bg-red-100 text-red-600 flex items-center justify-center mx-auto">
              <AlertCircle className="w-7 h-7" />
            </div>
            <h1 className="text-xl font-black text-brown-900">Login Google Gagal</h1>
            <p className="text-xs text-brown-600 leading-relaxed">{errorMessage}</p>
            <div className="pt-2">
              <Link
                to="/login"
                className="inline-flex items-center justify-center px-5 py-2.5 rounded-xl bg-caramel-500 hover:bg-caramel-600 text-white text-sm font-bold shadow-sm transition-colors"
              >
                Kembali ke Halaman Masuk
              </Link>
            </div>
          </>
        ) : (
          <>
            <div className="w-14 h-14 rounded-2xl bg-caramel-100 text-caramel-600 flex items-center justify-center mx-auto">
              <Loader2 className="w-7 h-7 animate-spin" />
            </div>
            <h1 className="text-xl font-black text-brown-900">Memproses Login Google...</h1>
            <p className="text-xs text-brown-500">
              Mohon tunggu sebentar, kami sedang menyiapkan sesi akun Calls Kitchen Anda.
            </p>
          </>
        )}
      </div>
    </div>
  )
}
