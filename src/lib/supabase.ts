import { createClient, SupabaseClient } from '@supabase/supabase-js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || ''
const supabaseAnonKey =
  import.meta.env.VITE_SUPABASE_ANON_KEY ||
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
  ''

export const isSupabaseConfigured = (): boolean => {
  return Boolean(
    supabaseUrl && 
    supabaseUrl.startsWith('http') &&
    supabaseUrl !== 'https://icnbtgkzzocjgjosenca.supabase.co/rest/v1/' && 
    supabaseAnonKey && 
    supabaseAnonKey.length > 20
  )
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
      supabaseUrl || 'https://icnbtgkzzocjgjosenca.supabase.co/rest/v1/', 
      supabaseAnonKey || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImljbmJ0Z2t6em9jamdqb3NlbmNhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTIyODMyMDUsImV4cCI6MjEwNzg1OTIwNX0.hT_PdihAmjt0ZcwNVYwYbEgIipyiGhwtxjKRmW86hk0', 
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
