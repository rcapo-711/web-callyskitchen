// ==============================================================================
// SUPABASE EDGE FUNCTION: create-qris-payment
// Integrasi Resmi Midtrans Core API (QRIS Dinamis)
//
// Secrets yang WAJIB diset di Supabase Edge Function Secrets (BUKAN VITE_*!):
//   supabase secrets set MIDTRANS_SERVER_KEY=SB-Mid-server-xxxx
//   supabase secrets set MIDTRANS_IS_PRODUCTION=false   (true untuk produksi)
//
// Deploy:
//   supabase functions deploy create-qris-payment
// ==============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1'
import { corsHeaders, jsonResponse } from '../_shared/cors.ts'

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

    if (!midtransServerKey) {
      return jsonResponse(
        {
          error:
            'MIDTRANS_SERVER_KEY belum dikonfigurasi pada Supabase Edge Function Secrets.',
          code: 'GATEWAY_NOT_CONFIGURED',
        },
        503
      )
    }

    // 1. Verifikasi JWT pengguna yang memanggil endpoint
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) {
      return jsonResponse({ error: 'Unauthorized: token tidak ditemukan.' }, 401)
    }

    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    })

    const {
      data: { user },
      error: authError,
    } = await userClient.auth.getUser()

    if (authError || !user) {
      return jsonResponse({ error: 'Unauthorized: sesi tidak valid.' }, 401)
    }

    const body = await req.json()
    const orderId = typeof body?.order_id === 'string' ? body.order_id.trim() : ''
    if (!orderId) {
      return jsonResponse({ error: 'order_id wajib diisi.' }, 400)
    }

    // 2. Gunakan service_role untuk membaca pesanan aktual dari database
    //    (JANGAN PERNAH mempercayai nominal gross_amount yang dikirim browser!)
    const adminClient = createClient(supabaseUrl, serviceRoleKey)

    const { data: order, error: orderError } = await adminClient
      .from('orders')
      .select('*, order_items(*)')
      .eq('id', orderId)
      .single()

    if (orderError || !order) {
      return jsonResponse({ error: 'Pesanan tidak ditemukan.' }, 404)
    }

    if (order.user_id !== user.id) {
      return jsonResponse({ error: 'Forbidden: Anda tidak memiliki akses ke pesanan ini.' }, 403)
    }

    if (order.payment_method !== 'qris') {
      return jsonResponse({ error: 'Metode pembayaran pesanan ini bukan QRIS.' }, 400)
    }

    if (order.payment_status === 'paid') {
      return jsonResponse({
        already_paid: true,
        status: 'paid',
        message: 'Pesanan ini sudah lunas.',
      })
    }

    // 3. Idempotency: jika sudah ada QRIS pending yang belum kedaluwarsa, kembalikan saja
    const { data: existingPayment } = await adminClient
      .from('payments')
      .select('*')
      .eq('order_id', order.id)
      .maybeSingle()

    const existingExpiry = existingPayment?.payment_details?.expiry_time
    if (
      existingPayment &&
      existingPayment.status === 'pending' &&
      existingPayment.payment_details?.mode === 'gateway' &&
      existingPayment.payment_details?.qr_string &&
      (!existingExpiry || new Date(existingExpiry).getTime() > Date.now() + 30_000)
    ) {
      return jsonResponse({
        transaction_id: existingPayment.gateway_reference,
        qr_string: existingPayment.payment_details.qr_string,
        qr_url: existingPayment.payment_details.qr_url,
        expiry_time: existingExpiry,
        status: existingPayment.status,
        is_sandbox: !isProduction,
        provider: 'Midtrans Core API QRIS',
        reused: true,
      })
    }

    // 4. Siapkan payload Midtrans Core API Charge QRIS
    //    Jika QRIS sebelumnya sudah kedaluwarsa, gunakan suffix attempt unik agar Midtrans menerima order_id baru
    const isRetry = Boolean(existingPayment?.payment_details?.mode === 'gateway' && existingPayment?.status === 'expired')
    const midtransOrderId = isRetry
      ? `${order.order_number}-R${Date.now().toString().slice(-4)}`
      : order.order_number

    const grossAmount = Math.round(Number(order.total_amount))
    const itemDetails = (order.order_items || []).map((item: any) => ({
      id: String(item.product_id).slice(0, 50),
      price: Math.round(Number(item.price)),
      quantity: Number(item.quantity),
      name: String(item.product_name).slice(0, 50),
    }))

    const shippingCost = Math.round(Number(order.shipping_cost || 0))
    if (shippingCost > 0) {
      itemDetails.push({
        id: 'SHIPPING',
        price: shippingCost,
        quantity: 1,
        name: 'Ongkos Kirim Calls Kitchen',
      })
    }

    // Pastikan jumlah item_details tepat sama dengan gross_amount
    const itemsSum = itemDetails.reduce(
      (sum: number, i: any) => sum + i.price * i.quantity,
      0
    )

    const midtransBaseUrl = isProduction
      ? 'https://api.midtrans.com'
      : 'https://api.sandbox.midtrans.com'

    const basicAuth = btoa(`${midtransServerKey}:`)

    const chargePayload: Record<string, unknown> = {
      payment_type: 'qris',
      transaction_details: {
        order_id: midtransOrderId,
        gross_amount: grossAmount,
      },
      qris: {
        acquirer: 'gopay',
      },
      custom_expiry: {
        expiry_duration: 15,
        unit: 'minute',
      },
      customer_details: {
        first_name: String(order.recipient_name || 'Pelanggan').slice(0, 50),
        phone: String(order.recipient_phone || '').slice(0, 20),
        email: user.email || undefined,
      },
    }

    if (itemsSum === grossAmount && itemDetails.length > 0) {
      chargePayload.item_details = itemDetails
    }

    const midtransRes = await fetch(`${midtransBaseUrl}/v2/charge`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Basic ${basicAuth}`,
      },
      body: JSON.stringify(chargePayload),
    })

    const midtransData = await midtransRes.json()

    if (!midtransRes.ok || (midtransData.status_code !== '201' && midtransData.status_code !== '200')) {
      console.error('Midtrans charge failed:', midtransData.status_code, midtransData.status_message)
      return jsonResponse(
        {
          error: midtransData.status_message || 'Gagal membuat transaksi QRIS di Midtrans.',
          status_code: midtransData.status_code,
        },
        502
      )
    }

    const qrAction = Array.isArray(midtransData.actions)
      ? midtransData.actions.find((a: any) => a.name === 'generate-qr-code')
      : null

    const now = new Date().toISOString()
    const expiryTime = midtransData.expiry_time
      ? new Date(midtransData.expiry_time.replace(' ', 'T') + '+07:00').toISOString()
      : new Date(Date.now() + 15 * 60 * 1000).toISOString()

    // 5. Simpan record pembayaran di database dengan mode 'gateway'
    const paymentDetails = {
      mode: 'gateway',
      provider: isProduction ? 'Midtrans QRIS' : 'Midtrans QRIS (Sandbox)',
      midtrans_order_id: midtransOrderId,
      qr_string: midtransData.qr_string || undefined,
      qr_url: qrAction?.url || undefined,
      expiry_time: expiryTime,
      is_sandbox: !isProduction,
    }

    const { error: upsertErr } = await adminClient.from('payments').upsert(
      {
        order_id: order.id,
        payment_method: 'qris',
        amount: grossAmount,
        status: 'pending',
        gateway_reference: midtransData.transaction_id || midtransOrderId,
        payment_details: paymentDetails,
        updated_at: now,
      },
      { onConflict: 'order_id' }
    )

    if (upsertErr) {
      throw upsertErr
    }

    await adminClient
      .from('orders')
      .update({ payment_status: 'pending', updated_at: now })
      .eq('id', order.id)

    return jsonResponse({
      transaction_id: midtransData.transaction_id || midtransOrderId,
      midtrans_order_id: midtransOrderId,
      qr_string: paymentDetails.qr_string,
      qr_url: paymentDetails.qr_url,
      expiry_time: expiryTime,
      status: 'pending',
      is_sandbox: !isProduction,
      provider: paymentDetails.provider,
    })
  } catch (err) {
    console.error('create-qris-payment error:', err)
    return jsonResponse({ error: (err as Error).message || 'Internal Server Error' }, 500)
  }
})
