import {
  CreatePaymentParams,
  PaymentTransactionResult,
  PaymentStatusCheckResult,
} from './types'
import { supabase, isSupabaseConfigured } from '../supabase'
import { PaymentStatus, QRISMode } from '../../types'

const PAYMENT_ENV = import.meta.env.VITE_PAYMENT_ENVIRONMENT || 'sandbox'

export class QRISAdapter {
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
   * Buat transaksi QRIS Dinamis resmi via Midtrans Core API (Supabase Edge Function).
   * Tidak ada fallback ke konversi EMVCo lokal maupun gambar QRIS statis.
   */
  public static async createQRISTransaction(
    params: CreatePaymentParams
  ): Promise<PaymentTransactionResult> {
    if (!isSupabaseConfigured() || !this.isGatewayEnabled()) {
      return {
        success: false,
        paymentMethod: 'qris',
        mode: 'gateway',
        status: 'pending',
        gatewayReference: '',
        message:
          'QRIS Dinamis Midtrans belum aktif. Pastikan Supabase & konfigurasi Midtrans sudah terpasang.',
        isSandbox: PAYMENT_ENV === 'sandbox',
        providerName: 'Midtrans Core API QRIS',
      }
    }

    try {
      const { data, error } = await supabase.functions.invoke('create-qris-payment', {
        body: {
          order_id: params.orderId,
          gross_amount: params.grossAmount,
          order_number: params.orderNumber,
        },
      })

      if (error) {
        throw error
      }

      if (data?.error) {
        throw new Error(data.error)
      }

      if (!data?.qr_string && !data?.qr_url) {
        return {
          success: false,
          paymentMethod: 'qris',
          mode: 'gateway',
          status: 'pending',
          gatewayReference: '',
          message: 'Midtrans tidak mengembalikan data QRIS dinamis.',
          isSandbox: Boolean(data?.is_sandbox ?? PAYMENT_ENV === 'sandbox'),
          providerName: data?.provider || 'Midtrans Core API QRIS',
        }
      }

      return {
        success: true,
        paymentMethod: 'qris',
        mode: 'gateway',
        status: 'pending',
        gatewayReference: data.transaction_id || `MID-${params.orderNumber}`,
        qrString: data.qr_string,
        qrUrl: data.qr_url,
        expiryTime: data.expiry_time,
        message: 'QRIS dinamis berhasil dibuat. Pembayaran diverifikasi otomatis.',
        isSandbox: Boolean(data.is_sandbox ?? PAYMENT_ENV === 'sandbox'),
        providerName: data.provider || 'Midtrans Core API QRIS',
      }
    } catch (err) {
      const message =
        (err as Error)?.message || 'Gagal membuat QRIS dinamis dari Midtrans.'
      console.warn('[Calls Kitchen] Edge Function create-qris-payment gagal:', err)

      return {
        success: false,
        paymentMethod: 'qris',
        mode: 'gateway',
        status: 'pending',
        gatewayReference: '',
        message,
        isSandbox: PAYMENT_ENV === 'sandbox',
        providerName: 'Midtrans Core API QRIS',
      }
    }
  }

  /**
   * Buat ulang QRIS dinamis resmi via Midtrans (mis. saat QR kedaluwarsa).
   */
  public static async regenerateGatewayQRIS(
    orderId: string
  ): Promise<PaymentTransactionResult> {
    if (!isSupabaseConfigured() || !this.isGatewayEnabled()) {
      return {
        success: false,
        paymentMethod: 'qris',
        mode: 'gateway',
        status: 'pending',
        gatewayReference: '',
        message: 'Gateway Midtrans belum aktif untuk membuat ulang QRIS dinamis.',
        isSandbox: PAYMENT_ENV === 'sandbox',
        providerName: 'Midtrans Core API QRIS',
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
        message:
          data?.error ||
          (error as Error)?.message ||
          'Gagal membuat ulang QRIS dinamis.',
        isSandbox: PAYMENT_ENV === 'sandbox',
        providerName: 'Midtrans Core API QRIS',
      }
    }

    return {
      success: true,
      paymentMethod: 'qris',
      mode: 'gateway',
      status: (data.status as PaymentStatus) || 'pending',
      gatewayReference: data.transaction_id || '',
      qrString: data.qr_string,
      qrUrl: data.qr_url,
      expiryTime: data.expiry_time,
      message: 'QRIS dinamis baru berhasil dibuat.',
      isSandbox: Boolean(data.is_sandbox ?? PAYMENT_ENV === 'sandbox'),
      providerName: data.provider || 'Midtrans Core API QRIS',
    }
  }

  /**
   * Upload bukti pembayaran dinonaktifkan untuk alur QRIS Dinamis Midtrans.
   */
  public static async uploadPaymentProof(
    _orderId: string,
    _proofUrl: string
  ): Promise<{ success: boolean; message: string }> {
    return {
      success: false,
      message:
        'QRIS Dinamis Midtrans diverifikasi otomatis dan tidak memerlukan unggah bukti transfer.',
    }
  }

  /**
   * Verifikasi manual dinonaktifkan karena status pembayaran dikelola webhook Midtrans.
   */
  public static async verifyPaymentByAdmin(
    _orderId: string,
    _adminId: string,
    _adminName: string
  ): Promise<{ success: boolean; message: string }> {
    return {
      success: false,
      message:
        'Transaksi QRIS Dinamis diverifikasi otomatis oleh Midtrans dan tidak diproses manual.',
    }
  }

  /**
   * Penolakan manual dinonaktifkan karena status pembayaran dikelola Midtrans.
   */
  public static async rejectPaymentByAdmin(
    _orderId: string,
    _adminId: string,
    _adminName: string,
    _reason: string
  ): Promise<{ success: boolean; message: string }> {
    return {
      success: false,
      message:
        'Transaksi QRIS Dinamis dikelola oleh server Midtrans dan tidak dapat ditolak manual.',
    }
  }

  /**
   * Cek status pembayaran QRIS Dinamis dari Midtrans / database Supabase.
   */
  public static async checkPaymentStatus(
    orderId: string,
    mode?: QRISMode
  ): Promise<PaymentStatusCheckResult> {
    if (isSupabaseConfigured()) {
      if (this.isGatewayEnabled() && (!mode || mode === 'gateway')) {
        try {
          const { data, error } = await supabase.functions.invoke('check-payment-status', {
            body: { order_id: orderId },
          })

          if (!error && data?.status) {
            return {
              orderId,
              status: data.status as PaymentStatus,
              isPaid: data.status === 'paid',
              mode: 'gateway',
              transactionTime: data.transaction_time,
              settlementTime: data.settlement_time,
              rawStatus: data.raw_status,
              message: data.message || 'Status berhasil diperiksa dari Midtrans.',
            }
          }
        } catch (err) {
          console.warn(
            '[Calls Kitchen] Edge Function check-payment-status gagal, cek database:',
            err
          )
        }
      }

      try {
        const { data: paymentRecord } = await supabase
          .from('payments')
          .select('*')
          .eq('order_id', orderId)
          .maybeSingle()

        if (paymentRecord) {
          const isPaid = paymentRecord.status === 'paid'
          return {
            orderId,
            status: paymentRecord.status as PaymentStatus,
            isPaid,
            mode: 'gateway',
            transactionTime: paymentRecord.created_at,
            settlementTime: paymentRecord.verified_at,
            message: isPaid
              ? 'Pembayaran telah terverifikasi lunas otomatis oleh Midtrans.'
              : 'Menunggu pembayaran QRIS dipindai dan diverifikasi oleh Midtrans.',
          }
        }
      } catch (err) {
        console.warn('[Calls Kitchen] Gagal membaca data pembayaran:', err)
      }
    }

    return {
      orderId,
      status: 'pending',
      isPaid: false,
      mode: 'gateway',
      message: 'Menunggu pembayaran QRIS dinamis.',
    }
  }
}
