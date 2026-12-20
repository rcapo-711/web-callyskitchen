// ==============================================================================
// SUPABASE EDGE FUNCTION: check-payment-status
// Memeriksa status pembayaran QRIS langsung ke API resmi Midtrans secara aman
//
// Deploy:
//   supabase functions deploy check-payment-status
// ==============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1'
import { corsHeaders, jsonResponse } from '../_shared/cors.ts'

function mapMidtransStatus(
  transactionStatus: string,
  fraudStatus?: string
): 'paid' | 'pending' | 'expired' | 'failed' | 'refunded' {
  switch (transactionStatus) {
    case 'settlement':
      return 'paid'
    case 'capture':
      return fraudStatus === 'challenge' ? 'pending' : 'paid'
    case 'pending':
      return 'pending'
    case 'expire':
      return 'expired'
    case 'refund':
    case 'partial_refund':
      return 'refunded'
    case 'cancel':
    case 'deny':
    case 'failure':
    default:
      return 'failed'
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405)
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
    const midtransServerKey = Deno.env.get('MIDTRANS_SERVER_KEY')
    const isProduction = Deno.env.get('MIDTRANS_IS_PRODUCTION') === 'true'

    if (!supabaseUrl || !supabaseAnonKey || !serviceRoleKey) {
      return jsonResponse({ error: 'Supabase environment secrets belum lengkap.' }, 500)
    }

    // 1. Verifikasi sesi pengguna
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) {
      return jsonResponse({ error: 'Unauthorized' }, 401)
    }

    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    })

    const {
      data: { user },
      error: authError,
    } = await userClient.auth.getUser()

    if (authError || !user) {
      return jsonResponse({ error: 'Unauthorized' }, 401)
    }

    const body = await req.json()
    const orderId = typeof body?.order_id === 'string' ? body.order_id.trim() : ''
    if (!orderId) {
      return jsonResponse({ error: 'order_id wajib diisi.' }, 400)
    }

    const adminClient = createClient(supabaseUrl, serviceRoleKey)

    const { data: order, error: orderError } = await adminClient
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single()

    if (orderError || !order) {
      return jsonResponse({ error: 'Pesanan tidak ditemukan.' }, 404)
    }

    // Hanya pemilik pesanan atau admin yang boleh cek status
    const { data: roleRows } = await adminClient
      .from('user_roles')
      .select('role')
      .eq('user_id', user.id)

    const isAdmin = Boolean(roleRows?.some((r: any) => r.role === 'admin'))
    if (order.user_id !== user.id && !isAdmin) {
      return jsonResponse({ error: 'Forbidden' }, 403)
    }

    const { data: payment } = await adminClient
      .from('payments')
      .select('*')
      .eq('order_id', order.id)
      .maybeSingle()

    if (!midtransServerKey || payment?.payment_details?.mode !== 'gateway') {
      return jsonResponse({
        order_id: order.id,
        status: payment?.status || order.payment_status,
        raw_status: payment?.status || order.payment_status,
        settlement_time: payment?.verified_at || null,
        message:
          payment?.status === 'paid'
            ? 'Pembayaran telah terverifikasi lunas.'
            : 'Status dibaca dari database lokal (gateway belum aktif pada transaksi ini).',
      })
    }

    const midtransOrderId =
      payment?.payment_details?.midtrans_order_id || order.order_number

    const midtransBaseUrl = isProduction
      ? 'https://api.midtrans.com'
      : 'https://api.sandbox.midtrans.com'

    const basicAuth = btoa(`${midtransServerKey}:`)

    const statusRes = await fetch(
      `${midtransBaseUrl}/v2/${encodeURIComponent(midtransOrderId)}/status`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Basic ${basicAuth}`,
        },
      }
    )

    const statusData = await statusRes.json()
    if (!statusRes.ok || statusData.status_code === '404') {
      return jsonResponse({
        order_id: order.id,
        status: payment.status,
        raw_status: statusData.status_message || 'not_found',
        message: 'Transaksi belum tercatat atau masih menunggu pembayaran.',
      })
    }

    const mappedStatus = mapMidtransStatus(
      statusData.transaction_status,
      statusData.fraud_status
    )

    // Sinkronkan ke database secara idempoten jika berubah
    if (order.payment_status !== mappedStatus && !(order.payment_status === 'paid' && mappedStatus !== 'refunded')) {
      const now = new Date().toISOString()
      const nextOrderStatus =
        mappedStatus === 'paid' && order.status === 'confirmed'
          ? 'processing'
          : order.status

      await adminClient
        .from('payments')
        .update({
          status: mappedStatus,
          verified_at: mappedStatus === 'paid' ? now : payment.verified_at,
          verified_by: mappedStatus === 'paid' ? 'midtrans_status_check' : payment.verified_by,
          payment_details: {
            ...(payment.payment_details || {}),
            raw_transaction_status: statusData.transaction_status,
            settlement_time: statusData.settlement_time || undefined,
          },
          updated_at: now,
        })
        .eq('order_id', order.id)

      await adminClient
        .from('orders')
        .update({
          payment_status: mappedStatus,
          status: nextOrderStatus,
          updated_at: now,
        })
        .eq('id', order.id)

      await adminClient.from('order_status_history').insert({
        order_id: order.id,
        previous_status: order.status,
        new_status: nextOrderStatus,
        changed_by: 'midtrans_status_check',
        notes: `Status pembayaran diperbarui melalui verifikasi API Midtrans menjadi "${mappedStatus}".`,
      })
    }

    const messageMap: Record<string, string> = {
      paid: 'Pembayaran QRIS telah terverifikasi lunas oleh Midtrans!',
      pending: 'Menunggu pembayaran dipindai dan diselesaikan.',
      expired: 'Kode QRIS telah kedaluwarsa. Silakan buat QRIS baru untuk melanjutkan.',
      failed: 'Transaksi pembayaran gagal atau dibatalkan.',
      refunded: 'Pembayaran telah dikembalikan (refund).',
    }

    return jsonResponse({
      order_id: order.id,
      status: mappedStatus,
      raw_status: statusData.transaction_status,
      transaction_time: statusData.transaction_time,
      settlement_time: statusData.settlement_time,
      message: messageMap[mappedStatus] || 'Status pembayaran berhasil diperiksa.',
    })
  } catch (err) {
    console.error('check-payment-status error:', err)
    return jsonResponse({ error: (err as Error).message || 'Internal Server Error' }, 500)
  }
})
