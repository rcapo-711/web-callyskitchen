import {
  CreatePaymentParams,
  PaymentTransactionResult,
  PaymentStatusCheckResult,
} from './types'
import { supabase, isSupabaseConfigured } from '../supabase'
import { PaymentStatus } from '../../types'

/**
 * QRIS Payment Adapter — Calls Kitchen (Midtrans Core API Only)
 *
 * Seluruh pembayaran QRIS diproses langsung melalui Midtrans Core API via
 * Supabase Edge Functions:
 * - `create-qris-payment`   : membuat QRIS dinamis berdasarkan nominal aktual dari database
 * - `check-payment-status`  : memeriksa status transaksi langsung ke API resmi Midtrans
 * - `midtrans-webhook`      : menerima notifikasi otomatis dengan verifikasi SHA-512
 *
 * Keamanan:
 * - `MIDTRANS_SERVER_KEY` HANYA disimpan di Supabase Edge Function Secrets (tidak pernah di `VITE_*`).
 * - Tidak ada QRIS statis, tidak ada unggah bukti bayar manual, dan tidak ada override status dari client.
 */

const PAYMENT_ENV = import.meta.env.VITE_PAYMENT_ENVIRONMENT || 'production'

export class QRISAdapter {
  /**
   * Cek apakah integrasi gateway Midtrans diaktifkan di konfigurasi frontend.
   */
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
   * Buat transaksi QRIS dinamis melalui Supabase Edge Function `create-qris-payment` (Midtrans).
   */
  public static async createQRISTransaction(
    params: CreatePaymentParams
  ): Promise<PaymentTransactionResult> {
    if (!isSupabaseConfigured()) {
      return {
        success: false,
        paymentMethod: 'qris',
        status: 'pending',
        gatewayReference: '',
        message:
          'Pembayaran QRIS Midtrans membutuhkan koneksi Supabase aktif. Lengkapi VITE_SUPABASE_URL dan VITE_SUPABASE_ANON_KEY di file .env.',
        isSandbox: PAYMENT_ENV === 'production',
        providerName: 'Midtrans Core API QRIS',
      }
    }

    if (!this.isGatewayEnabled()) {
      return {
        success: false,
        paymentMethod: 'qris',
        status: 'pending',
        gatewayReference: '',
        message:
          'Gateway QRIS Midtrans belum diaktifkan. Set VITE_ENABLE_MIDTRANS_QRIS=true (dan Client Key Midtrans) di .env serta deploy Edge Functions Midtrans.',
        isSandbox: PAYMENT_ENV === 'production',
        providerName: 'Midtrans Core API QRIS',
      }
    }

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

      if (data?.already_paid) {
        return {
          success: true,
          paymentMethod: 'qris',
          status: 'paid',
          gatewayReference: data.transaction_id || `MID-${params.orderNumber}`,
          message: 'Pesanan ini sudah lunas.',
          isSandbox: Boolean(data.is_sandbox ?? PAYMENT_ENV === 'production'),
          providerName: data.provider || 'Midtrans Core API QRIS',
        }
      }

      if (!data?.qr_string && !data?.qr_url) {
        throw new Error('Midtrans tidak mengembalikan data QRIS dinamis.')
      }

      return {
        success: true,
        paymentMethod: 'qris',
        status: (data.status as PaymentStatus) || 'pending',
        gatewayReference: data.transaction_id || `MID-${params.orderNumber}`,
        qrString: data.qr_string,
        qrUrl: data.qr_url,
        expiryTime: data.expiry_time,
        message: 'QRIS dinamis berhasil dibuat oleh Midtrans.',
        isSandbox: Boolean(data.is_sandbox ?? PAYMENT_ENV === 'production'),
        providerName: data.provider || 'Midtrans Core API QRIS',
      }
    } catch (err) {
      const message =
        (err as Error)?.message ||
        'Gagal terhubung ke layanan QRIS Midtrans (Supabase Edge Function).'
      console.error('[Calls Kitchen] create-qris-payment gagal:', err)
      return {
        success: false,
        paymentMethod: 'qris',
        status: 'pending',
        gatewayReference: '',
        message,
        isSandbox: PAYMENT_ENV === 'production',
        providerName: 'Midtrans Core API QRIS',
      }
    }
  }

  /**
   * Buat ulang QRIS dinamis Midtrans untuk pesanan yang sudah dibuat (mis. saat QR sebelumnya kedaluwarsa atau gagal dibuat).
   */
  public static async regenerateGatewayQRIS(
    orderId: string
  ): Promise<PaymentTransactionResult> {
    return this.createQRISTransaction({
      orderId,
      orderNumber: '',
      grossAmount: 0,
      customerDetails: {
        fullName: '',
        phone: '',
        address: '',
      },
      items: [],
    })
  }

  /**
   * Periksa status pembayaran QRIS langsung ke API resmi Midtrans melalui Edge Function `check-payment-status`.
   */
  public static async checkPaymentStatus(
    orderId: string
  ): Promise<PaymentStatusCheckResult> {
    if (!isSupabaseConfigured()) {
      return {
        orderId,
        status: 'pending',
        isPaid: false,
        message: 'Supabase belum dikonfigurasi sehingga status Midtrans tidak dapat diperiksa.',
      }
    }

    if (this.isGatewayEnabled()) {
      try {
        const { data, error } = await supabase.functions.invoke('check-payment-status', {
          body: { order_id: orderId },
        })

        if (error) {
          throw error
        }

        if (data?.status) {
          return {
            orderId,
            status: data.status as PaymentStatus,
            isPaid: data.status === 'paid',
            transactionTime: data.transaction_time,
            settlementTime: data.settlement_time,
            rawStatus: data.raw_status,
            message: data.message || 'Status pembayaran berhasil diverifikasi dari Midtrans.',
          }
        }
      } catch (err) {
        console.warn('[Calls Kitchen] Edge Function check-payment-status gagal:', err)
      }
    }

    // Fallback baca status terkini dari tabel payments di database (read-only)
    try {
      const { data: paymentRecord } = await supabase
        .from('payments')
        .select('status, created_at, verified_at')
        .eq('order_id', orderId)
        .maybeSingle()

      if (paymentRecord) {
        const isPaid = paymentRecord.status === 'paid'
        return {
          orderId,
          status: paymentRecord.status as PaymentStatus,
          isPaid,
          transactionTime: paymentRecord.created_at,
          settlementTime: paymentRecord.verified_at,
          message: isPaid
            ? 'Pembayaran QRIS telah terverifikasi lunas oleh Midtrans.'
            : 'Menunggu pembayaran dipindai dan diverifikasi otomatis oleh Midtrans.',
        }
      }
    } catch (err) {
      console.warn('[Calls Kitchen] Gagal membaca tabel payments:', err)
    }

    return {
      orderId,
      status: 'pending',
      isPaid: false,
      message: 'Transaksi QRIS Midtrans belum terbentuk atau masih menunggu pembayaran.',
    }
  }
}
