// ==============================================================================
// SUPABASE EDGE FUNCTION: midtrans-webhook
// Menerima HTTP Notification dari Midtrans & memverifikasi signature SHA-512
//
// URL Webhook untuk dimasukkan di Dashboard Midtrans -> Settings -> Configuration:
//   https://<PROJECT-REF>.supabase.co/functions/v1/midtrans-webhook
//
// Deploy (WAJIB --no-verify-jwt karena dipanggil oleh server Midtrans):
//   supabase functions deploy midtrans-webhook --no-verify-jwt
// ==============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1'
import { corsHeaders, jsonResponse } from '../_shared/cors.ts'

async function sha512Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input)
  const hashBuffer = await crypto.subtle.digest('SHA-512', data)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let result = 0
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return result === 0
}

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
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
    const midtransServerKey = Deno.env.get('MIDTRANS_SERVER_KEY')

    if (!supabaseUrl || !serviceRoleKey || !midtransServerKey) {
      return jsonResponse({ error: 'Server secrets belum dikonfigurasi.' }, 500)
    }

    const notification = await req.json()
    const {
      order_id: midtransOrderId,
      status_code: statusCode,
      gross_amount: grossAmount,
      signature_key: signatureKey,
      transaction_status: transactionStatus,
      fraud_status: fraudStatus,
      transaction_id: transactionId,
      settlement_time: settlementTime,
    } = notification || {}

    if (!midtransOrderId || !statusCode || !grossAmount || !signatureKey || !transactionStatus) {
      return jsonResponse({ error: 'Payload notifikasi tidak lengkap.' }, 400)
    }

    // 1. WAJIB verifikasi SHA-512 signature dari Midtrans
    const expectedSignature = await sha512Hex(
      `${midtransOrderId}${statusCode}${grossAmount}${midtransServerKey}`
    )

    if (!timingSafeEqual(expectedSignature.toLowerCase(), String(signatureKey).toLowerCase())) {
      console.warn('Invalid Midtrans webhook signature for order:', midtransOrderId)
      return jsonResponse({ error: 'Invalid signature' }, 403)
    }

    const adminClient = createClient(supabaseUrl, serviceRoleKey)

    // 2. Cari order berdasarkan order_number asli (hapus suffix retry -RXXXX bila ada)
    const baseOrderNumber = String(midtransOrderId).replace(/-R\d{4}$/, '')

    const { data: order, error: orderError } = await adminClient
      .from('orders')
      .select('*')
      .eq('order_number', baseOrderNumber)
      .single()

    if (orderError || !order) {
      console.warn('Order not found for Midtrans webhook:', midtransOrderId)
      return jsonResponse({ error: 'Order not found' }, 404)
    }

    // 3. Validasi nominal pembayaran cocok persis dengan database
    const notifiedAmount = Math.round(Number(grossAmount))
    const expectedAmount = Math.round(Number(order.total_amount))

    if (!Number.isFinite(notifiedAmount) || notifiedAmount !== expectedAmount) {
      console.error(
        'Amount mismatch on webhook:',
        baseOrderNumber,
        `expected=${expectedAmount}`,
        `received=${notifiedAmount}`
      )
      return jsonResponse({ error: 'Amount mismatch' }, 400)
    }

    const mappedStatus = mapMidtransStatus(transactionStatus, fraudStatus)

    // 4. Idempotency: jangan timpa pesanan yang sudah 'paid' dengan status pending/expired lama
    if (order.payment_status === 'paid' && mappedStatus !== 'refunded') {
      return jsonResponse({ ok: true, idempotent: true, status: 'paid' })
    }

    const now = new Date().toISOString()

    // Ambil payment record sebelumnya agar details lama tidak hilang
    const { data: existingPayment } = await adminClient
      .from('payments')
      .select('*')
      .eq('order_id', order.id)
      .maybeSingle()

    const updatedDetails = {
      ...(existingPayment?.payment_details || {}),
      mode: 'gateway',
      midtrans_order_id: midtransOrderId,
      raw_transaction_status: transactionStatus,
      settlement_time: settlementTime || undefined,
      last_webhook_at: now,
    }

    await adminClient.from('payments').upsert(
      {
        order_id: order.id,
        payment_method: 'qris',
        amount: expectedAmount,
        status: mappedStatus,
        gateway_reference: transactionId || existingPayment?.gateway_reference || midtransOrderId,
        payment_details: updatedDetails,
        verified_at: mappedStatus === 'paid' ? now : existingPayment?.verified_at || null,
        verified_by: mappedStatus === 'paid' ? 'midtrans_webhook' : existingPayment?.verified_by || null,
        updated_at: now,
      },
      { onConflict: 'order_id' }
    )

    // Tentukan status pesanan baru (jangan turunkan status yang sudah dikirim/selesai)
    let nextOrderStatus = order.status
    if (mappedStatus === 'paid' && order.status === 'confirmed') {
      nextOrderStatus = 'processing'
    }

    await adminClient
      .from('orders')
      .update({
        payment_status: mappedStatus,
        status: nextOrderStatus,
        updated_at: now,
      })
      .eq('id', order.id)

    if (order.payment_status !== mappedStatus) {
      await adminClient.from('order_status_history').insert({
        order_id: order.id,
        previous_status: order.status,
        new_status: nextOrderStatus,
        changed_by: 'midtrans_webhook',
        notes: `Status pembayaran diperbarui otomatis oleh Midtrans menjadi "${mappedStatus}" (${transactionStatus}).`,
      })
    }

    return jsonResponse({ ok: true, order_number: baseOrderNumber, status: mappedStatus })
  } catch (err) {
    console.error('midtrans-webhook error:', err)
    return jsonResponse({ error: (err as Error).message || 'Internal Server Error' }, 500)
  }
})
