import {
  CreatePaymentParams,
  PaymentTransactionResult,
  PaymentStatusCheckResult,
} from './types'
import { supabase, isSupabaseConfigured } from '../supabase'
import { PaymentStatus, QRISMode } from '../../types'
import { convertStaticToDynamicQRIS, validateQRISPayload } from './qrisDynamic'

/**
 * QRIS Payment Adapter — Calls Kitchen
 *
 * Mendukung 3 mode pembayaran QRIS secara berurutan (prioritas tertinggi ke fallback):
 *
 * 1. `gateway` — QRIS Dinamis Resmi via Midtrans Core API (Supabase Edge Functions):
 *    - Aktif bila Supabase live dikonfigurasi DAN `VITE_PAYMENT_GATEWAY_CLIENT_KEY` diset
 *      (atau `VITE_ENABLE_MIDTRANS_QRIS=true`).
 *    - Secret Key (`MIDTRANS_SERVER_KEY`) HANYA ada di Supabase Edge Function Secrets.
 *    - Nominal selalu diambil dari database server, dan verifikasi otomatis lewat webhook SHA-512.
 *
 * 2. `static_dynamic` — QRIS Statis → Dinamis (EMVCo TLV + CRC16-CCITT):
 *    - Aktif bila pemilik toko sudah mengisi string QRIS statis asli di Pengaturan Toko
 *      (`store_settings.qris_static_payload`) atau `VITE_STATIC_QRIS_PAYLOAD`.
 *    - Menghasilkan kode QRIS dengan Tag 01 = "12" (dinamis), Tag 54 = nominal eksak Rupiah,
 *      Tag 62.01 = nomor pesanan, dan checksum CRC16 Tag 63 yang valid sesuai standar Bank Indonesia.
 *    - Pembeli TIDAK perlu mengetik nominal manual saat scan!
 *    - Karena tidak ada webhook bank otomatis, pembeli tetap mengunggah bukti transfer
 *      untuk diverifikasi oleh admin di Dashboard Admin.
 *
 * 3. `static` — Fallback QRIS Statis Gambar (`/images/qris.jpeg`):
 *    - Digunakan jika gateway Midtrans maupun string QRIS statis belum dikonfigurasi.
 */

const PAYMENT_ENV = import.meta.env.VITE_PAYMENT_ENVIRONMENT || 'sandbox'

export class QRISAdapter {
  public static readonly STATIC_QR_URL = '/images/qris.jpeg'

  public static isGatewayEnabled(): boolean {
    const flag = import.meta.env.VITE_ENABLE_MIDTRANS_QRIS
    const clientKey = import.meta.env.VITE_PAYMENT_GATEWAY_CLIENT_KEY
    if (flag === 'true') return true
    return Boolean(
      clientKey &&
        clientKey !== 'your-payment-gateway-client-key' &&
        clientKey !== 'your-midtrans-client-key-here' &&
        clientKey.length > 5
    )
  }

  /**
   * Ambil string QRIS statis asli milik toko dari store_settings (Supabase / localStorage) atau env.
   */
  public static async getConfiguredStaticPayload(): Promise<string | null> {
    // 1. Cek store_settings di Supabase jika aktif
    if (isSupabaseConfigured()) {
      try {
        const { data } = await supabase
          .from('store_settings')
          .select('value')
          .eq('key', 'general')
          .maybeSingle()

        const dbPayload = data?.value?.qris_static_payload
        if (typeof dbPayload === 'string' && dbPayload.trim().length > 20) {
          return dbPayload.trim()
        }
      } catch (err) {
        console.warn('Could not load qris_static_payload from store_settings:', err)
      }
    }

    // 2. Cek localStorage (untuk mode lokal / preview)
    try {
      const localRaw = localStorage.getItem('calls_kitchen_store_settings')
      if (localRaw) {
        const parsed = JSON.parse(localRaw)
        if (typeof parsed?.qris_static_payload === 'string' && parsed.qris_static_payload.trim().length > 20) {
          return parsed.qris_static_payload.trim()
        }
      }
    } catch {
      // Ignore parse error
    }

    // 3. Cek environment variable publik (payload QRIS statis bukan secret key)
    const envPayload = import.meta.env.VITE_STATIC_QRIS_PAYLOAD
    if (typeof envPayload === 'string' && envPayload.trim().length > 20) {
      return envPayload.trim()
    }

    return null
  }

  /**
   * Buat transaksi QRIS dinamis untuk sebuah pesanan.
   * Memilih secara otomatis antara Midtrans Core API Gateway, EMVCo Static-to-Dynamic, atau fallback statis.
   */
  public static async createQRISTransaction(
    params: CreatePaymentParams
  ): Promise<PaymentTransactionResult> {
    // -------------------------------------------------------------------------
    // MODE 1: Midtrans Core API QRIS Dinamis (via Supabase Edge Function)
    // -------------------------------------------------------------------------
    if (isSupabaseConfigured() && this.isGatewayEnabled()) {
      try {
        const { data, error } = await supabase.functions.invoke('create-qris-payment', {
          body: {
            order_id: params.orderId,
          },
        })

        if (error) {
          throw error
        }

        if (data?.error) {
          throw new Error(data.error)
        }

        if (data?.qr_string || data?.qr_url) {
          return {
            success: true,
            paymentMethod: 'qris',
            mode: 'gateway',
            status: 'pending',
            gatewayReference: data.transaction_id || `MID-${params.orderNumber}`,
            qrString: data.qr_string,
            qrUrl: data.qr_url,
            expiryTime: data.expiry_time,
            message: 'QRIS dinamis resmi berhasil dibuat. Pembayaran diverifikasi otomatis.',
            isSandbox: Boolean(data.is_sandbox ?? PAYMENT_ENV === 'sandbox'),
            providerName: data.provider || 'Midtrans Core API QRIS',
          }
        }
      } catch (err) {
        console.warn(
          '[Calls Kitchen] Edge Function create-qris-payment gagal/belum aktif, memeriksa mode QRIS dinamis berikutnya:',
          err
        )
      }
    }

    // -------------------------------------------------------------------------
    // MODE 2: EMVCo Static-to-Dynamic QRIS Converter (nominal eksak + CRC16 valid)
    // -------------------------------------------------------------------------
    const staticPayload = await this.getConfiguredStaticPayload()
    if (staticPayload) {
      const validation = validateQRISPayload(staticPayload)
      if (validation.valid) {
        try {
          const dynamicQrString = convertStaticToDynamicQRIS(
            staticPayload,
            params.grossAmount,
            params.orderNumber
          )
          return {
            success: true,
            paymentMethod: 'qris',
            mode: 'static_dynamic',
            status: 'pending',
            gatewayReference: `QRIS-DYN-${params.orderNumber}`,
            qrString: dynamicQrString,
            message:
              'QRIS dinamis dengan nominal otomatis berhasil dibuat. Setelah transfer, unggah bukti pembayaran untuk konfirmasi admin.',
            isSandbox: false,
            providerName: validation.merchantName
              ? `QRIS Dinamis — ${validation.merchantName}`
              : 'QRIS Dinamis Calls Kitchen',
          }
        } catch (err) {
          console.warn('[Calls Kitchen] Gagal mengonversi QRIS statis ke dinamis:', err)
        }
      } else {
        console.warn('[Calls Kitchen] String QRIS statis tidak valid:', validation.error)
      }
    }

    // -------------------------------------------------------------------------
    // MODE 3: Fallback ke QRIS statis gambar (/images/qris.jpeg)
    // -------------------------------------------------------------------------
    return {
      success: true,
      paymentMethod: 'qris',
      mode: 'static',
      status: 'pending',
      gatewayReference: `QRIS-STATIC-${params.orderNumber}`,
      qrUrl: this.STATIC_QR_URL,
      message:
        'Silakan pindai kode QRIS dan masukkan nominal sesuai total tagihan, lalu unggah bukti transfer.',
      isSandbox: false,
      providerName: 'QRIS Calls Kitchen',
    }
  }

  /**
   * Minta ulang QRIS dinamis untuk pesanan yang sudah dibuat (mis. saat QR sebelumnya kedaluwarsa).
   */
  public static async regenerateGatewayQRIS(
    orderId: string
  ): Promise<PaymentTransactionResult> {
    if (!isSupabaseConfigured() || !this.isGatewayEnabled()) {
      return {
        success: false,
        paymentMethod: 'qris',
        mode: 'static',
        status: 'pending',
        gatewayReference: '',
        message: 'Gateway Midtrans belum aktif untuk membuat ulang QRIS otomatis.',
        isSandbox: PAYMENT_ENV === 'sandbox',
        providerName: 'Calls Kitchen QRIS',
      }
    }

    const { data, error } = await supabase.functions.invoke('create-qris-payment', {
      body: { order_id: orderId },
    })

    if (error || data?.error) {
      return {
        success: false,
        paymentMethod: 'qris',
        mode: 'gateway',
        status: 'pending',
        gatewayReference: '',
        message: data?.error || (error as Error)?.message || 'Gagal membuat ulang QRIS.',
        isSandbox: PAYMENT_ENV === 'sandbox',
        providerName: 'Midtrans Core API QRIS',
      }
    }

    return {
      success: true,
      paymentMethod: 'qris',
      mode: 'gateway',
      status: data.status || 'pending',
      gatewayReference: data.transaction_id,
      qrString: data.qr_string,
      qrUrl: data.qr_url,
      expiryTime: data.expiry_time,
      message: 'QRIS dinamis baru berhasil dibuat.',
      isSandbox: Boolean(data.is_sandbox ?? PAYMENT_ENV === 'sandbox'),
      providerName: data.provider || 'Midtrans Core API QRIS',
    }
  }

  /**
   * Upload dan simpan bukti transfer (hanya untuk mode `static` / `static_dynamic`).
   */
  public static async uploadPaymentProof(
    orderId: string,
    proofUrl: string
  ): Promise<{ success: boolean; message: string }> {
    const now = new Date().toISOString()

    try {
      if (isSupabaseConfigured()) {
        const { data: existingPayment } = await supabase
          .from('payments')
          .select('payment_details, status')
          .eq('order_id', orderId)
          .single()

        if (existingPayment?.status === 'paid') {
          return {
            success: true,
            message: 'Pembayaran pesanan ini sudah terverifikasi lunas.',
          }
        }

        const currentDetails = (existingPayment?.payment_details as Record<string, any>) || {}

        const { error: paymentError } = await supabase
          .from('payments')
          .update({
            status: 'pending' as PaymentStatus,
            payment_details: {
              ...currentDetails,
              proof_url: proofUrl,
              proof_uploaded_at: now,
            },
            updated_at: now,
          })
          .eq('order_id', orderId)

        if (paymentError) throw paymentError

        await supabase
          .from('order_status_history')
          .insert({
            order_id: orderId,
            previous_status: null,
            new_status: 'confirmed',
            notes: 'Pelanggan telah mengunggah bukti transfer pembayaran QRIS.',
          })
          .then()
      }

      // Local fallback sync (hanya saat Supabase offline)
      if (!isSupabaseConfigured()) {
        try {
          const localOrders = JSON.parse(
            localStorage.getItem('calls_kitchen_local_orders') || '[]'
          )
          const updatedOrders = localOrders.map((o: any) => {
            if (o.id === orderId) {
              return {
                ...o,
                payment: {
                  ...(o.payment || {}),
                  payment_details: {
                    ...(o.payment?.payment_details || {}),
                    proof_url: proofUrl,
                    proof_uploaded_at: now,
                  },
                },
              }
            }
            return o
          })
          localStorage.setItem('calls_kitchen_local_orders', JSON.stringify(updatedOrders))
        } catch {
          // Ignore local storage error
        }
      }

      return {
        success: true,
        message: 'Bukti pembayaran berhasil diunggah. Menunggu konfirmasi admin.',
      }
    } catch (err) {
      console.error('Error uploading payment proof:', err)
      return {
        success: false,
        message: 'Gagal mengunggah bukti transfer: ' + (err as Error).message,
      }
    }
  }

  /**
   * Verifikasi manual pembayaran QRIS oleh admin (HANYA untuk mode `static` / `static_dynamic`).
   */
  public static async verifyPaymentByAdmin(
    orderId: string,
    adminId: string,
    adminName: string
  ): Promise<{ success: boolean; message: string }> {
    const now = new Date().toISOString()

    try {
      if (isSupabaseConfigured()) {
        const { data: existingPayment } = await supabase
          .from('payments')
          .select('payment_details')
          .eq('order_id', orderId)
          .maybeSingle()

        if (existingPayment?.payment_details?.mode === 'gateway') {
          return {
            success: false,
            message:
              'Transaksi QRIS gateway diverifikasi otomatis oleh Midtrans dan tidak boleh dipaksa lunas secara manual.',
          }
        }

        const { error: paymentError } = await supabase
          .from('payments')
          .update({
            status: 'paid' as PaymentStatus,
            verified_at: now,
            verified_by: adminId,
            updated_at: now,
          })
          .eq('order_id', orderId)

        if (paymentError) throw paymentError

        const { error: orderError } = await supabase
          .from('orders')
          .update({
            payment_status: 'paid' as PaymentStatus,
            status: 'processing',
            updated_at: now,
          })
          .eq('id', orderId)

        if (orderError) throw orderError

        await supabase.from('order_status_history').insert({
          order_id: orderId,
          previous_status: 'confirmed',
          new_status: 'processing',
          changed_by: adminId,
          notes: `Pembayaran QRIS telah diverifikasi lunas oleh admin ${adminName}.`,
        })
      }

      if (!isSupabaseConfigured()) {
        try {
          const localOrders = JSON.parse(
            localStorage.getItem('calls_kitchen_local_orders') || '[]'
          )
          const updatedOrders = localOrders.map((o: any) => {
            if (o.id === orderId) {
              return {
                ...o,
                status: 'processing',
                payment_status: 'paid',
                updated_at: now,
                payment: {
                  ...(o.payment || {}),
                  status: 'paid',
                  verified_at: now,
                  verified_by: adminId,
                },
              }
            }
            return o
          })
          localStorage.setItem('calls_kitchen_local_orders', JSON.stringify(updatedOrders))
        } catch {
          // Ignore local error
        }
      }

      return {
        success: true,
        message: `Pembayaran QRIS berhasil diverifikasi oleh ${adminName}. Pesanan kini diproses.`,
      }
    } catch (err) {
      console.error('Error verifying QRIS payment:', err)
      return {
        success: false,
        message: 'Gagal memverifikasi pembayaran: ' + (err as Error).message,
      }
    }
  }

  /**
   * Tolak pembayaran QRIS oleh admin (untuk mode `static` / `static_dynamic`).
   */
  public static async rejectPaymentByAdmin(
    orderId: string,
    adminId: string,
    adminName: string,
    reason: string
  ): Promise<{ success: boolean; message: string }> {
    const now = new Date().toISOString()

    try {
      if (isSupabaseConfigured()) {
        const { data: existingPayment } = await supabase
          .from('payments')
          .select('payment_details')
          .eq('order_id', orderId)
          .single()

        const currentDetails = (existingPayment?.payment_details as Record<string, any>) || {}

        if (currentDetails.mode === 'gateway') {
          return {
            success: false,
            message:
              'Transaksi QRIS gateway dikelola oleh server Midtrans dan tidak dapat ditolak manual dari sini.',
          }
        }

        const { error: paymentError } = await supabase
          .from('payments')
          .update({
            status: 'failed' as PaymentStatus,
            payment_details: {
              ...currentDetails,
              rejection_reason: reason,
              rejected_by: adminName,
              rejected_at: now,
            },
            updated_at: now,
          })
          .eq('order_id', orderId)

        if (paymentError) throw paymentError

        const { error: orderError } = await supabase
          .from('orders')
          .update({
            payment_status: 'failed' as PaymentStatus,
            status: 'cancelled',
            cancellation_reason: reason,
            updated_at: now,
          })
          .eq('id', orderId)

        if (orderError) throw orderError

        await supabase.from('order_status_history').insert({
          order_id: orderId,
          previous_status: 'confirmed',
          new_status: 'cancelled',
          changed_by: adminId,
          notes: `Pembayaran QRIS ditolak oleh admin ${adminName}. Alasan: ${reason}`,
        })
      }

      if (!isSupabaseConfigured()) {
        try {
          const localOrders = JSON.parse(
            localStorage.getItem('calls_kitchen_local_orders') || '[]'
          )
          const updatedOrders = localOrders.map((o: any) => {
            if (o.id === orderId) {
              return {
                ...o,
                status: 'cancelled',
                payment_status: 'failed',
                cancellation_reason: reason,
                updated_at: now,
                payment: {
                  ...(o.payment || {}),
                  status: 'failed',
                  payment_details: {
                    ...(o.payment?.payment_details || {}),
                    rejection_reason: reason,
                  },
                },
              }
            }
            return o
          })
          localStorage.setItem('calls_kitchen_local_orders', JSON.stringify(updatedOrders))
        } catch {
          // Ignore local error
        }
      }

      return {
        success: true,
        message: 'Pembayaran QRIS telah ditolak.',
      }
    } catch (err) {
      console.error('Error rejecting QRIS payment:', err)
      return {
        success: false,
        message: 'Gagal menolak pembayaran: ' + (err as Error).message,
      }
    }
  }

  /**
   * Cek status pembayaran QRIS.
   * Untuk mode `gateway`, memanggil Edge Function `check-payment-status` agar langsung terverifikasi dari Midtrans.
   */
  public static async checkPaymentStatus(
    orderId: string,
    mode?: QRISMode
  ): Promise<PaymentStatusCheckResult> {
    if (isSupabaseConfigured()) {
      // Jika mode gateway (atau belum diketahui dan gateway aktif), panggil Edge Function server-side
      if (this.isGatewayEnabled() && (!mode || mode === 'gateway')) {
        try {
          const { data, error } = await supabase.functions.invoke('check-payment-status', {
            body: { order_id: orderId },
          })

          if (!error && data && data.status) {
            return {
              orderId,
              status: data.status as PaymentStatus,
              isPaid: data.status === 'paid',
              mode: 'gateway',
              transactionTime: data.transaction_time,
              settlementTime: data.settlement_time,
              rawStatus: data.raw_status,
              message: data.message || 'Status berhasil diperiksa dari server gateway.',
            }
          }
        } catch (err) {
          console.warn('Edge Function check-payment-status gagal, membaca status database:', err)
        }
      }

      try {
        const { data: paymentRecord } = await supabase
          .from('payments')
          .select('*')
          .eq('order_id', orderId)
          .single()

        if (paymentRecord) {
          const isPaid = paymentRecord.status === 'paid'
          const hasProof = Boolean(paymentRecord.payment_details?.proof_url)
          const recordMode = paymentRecord.payment_details?.mode as QRISMode | undefined
          return {
            orderId,
            status: paymentRecord.status,
            isPaid,
            mode: recordMode,
            transactionTime: paymentRecord.created_at,
            settlementTime: paymentRecord.verified_at,
            message: isPaid
              ? recordMode === 'gateway'
                ? 'Pembayaran telah terverifikasi lunas otomatis oleh payment gateway.'
                : 'Pembayaran telah terverifikasi lunas oleh admin.'
              : recordMode === 'gateway'
              ? 'Menunggu pembayaran dipindai dan diverifikasi otomatis oleh Midtrans.'
              : hasProof
              ? 'Bukti transfer diterima. Menunggu verifikasi admin.'
              : 'Menunggu pembayaran dan unggah bukti transfer.',
          }
        }
      } catch (err) {
        console.warn('Error reading payment record:', err)
      }
    }

    // Local storage check
    try {
      const localOrders = JSON.parse(
        localStorage.getItem('calls_kitchen_local_orders') || '[]'
      )
      const found = localOrders.find((o: any) => o.id === orderId)
      if (found) {
        const isPaid = found.payment_status === 'paid' || found.payment?.status === 'paid'
        const hasProof = Boolean(found.payment?.payment_details?.proof_url)
        const recordMode = found.payment?.payment_details?.mode as QRISMode | undefined
        return {
          orderId,
          status: found.payment_status || 'pending',
          isPaid,
          mode: recordMode,
          message: isPaid
            ? 'Pembayaran telah terverifikasi lunas.'
            : hasProof
            ? 'Bukti transfer diterima. Menunggu verifikasi admin.'
            : 'Menunggu pembayaran dan unggah bukti transfer.',
        }
      }
    } catch {
      // Ignore
    }

    return {
      orderId,
      status: 'pending',
      isPaid: false,
      message: 'Menunggu pembayaran QRIS.',
    }
  }
}
