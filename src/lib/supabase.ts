import { createClient, SupabaseClient } from '@supabase/supabase-js'

const VITE_SUPABASE_URL = 'https://icnbtgkzzocjgjosenca.supabase.co'
const VITE_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImljbmJ0Z2t6em9jamdqb3NlbmNhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTIyODMyMDUsImV4cCI6MjEwNzg1OTIwNX0.hT_PdihAmjt0ZcwNVYwYbEgIipyiGhwtxjKRmW86hk0'

const rawUrl = (import.meta.env.VITE_SUPABASE_URL || '').trim()
const supabaseUrl = rawUrl.replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '')

const supabaseAnonKey = (
  import.meta.env.VITE_SUPABASE_ANON_KEY ||
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
  ''
).trim()

export const isSupabaseConfigured = (): boolean => {
  const urlToCheck = supabaseUrl || VITE_SUPABASE_URL
  const keyToCheck = supabaseAnonKey || VITE_SUPABASE_ANON_KEY
  return Boolean(urlToCheck.startsWith('https://') && keyToCheck.length > 20)
}

let clientInstance: SupabaseClient | null = null

export const getSupabase = (): SupabaseClient => {
  if (!clientInstance) {
    if (!isSupabaseConfigured()) {
      console.warn(
        '[Calls Kitchen] Supabase anon key is not yet configured. The app will use local state mode. Add VITE_SUPABASE_ANON_KEY to .env to connect to live Supabase backend.'
      )
    }

    clientInstance = createClient(
      supabaseUrl || VITE_SUPABASE_URL,
      supabaseAnonKey || VITE_SUPABASE_ANON_KEY,
      {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
        },
      }
    )
  }
  return clientInstance
}

export const supabase = getSupabase()
