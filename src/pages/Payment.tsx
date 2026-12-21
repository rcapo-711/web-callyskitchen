import React, { useState, useEffect, useCallback } from 'react'
import { useParams, useSearchParams, Link } from 'react-router-dom'
import { QRCodeSVG } from 'qrcode.react'
import {
  CheckCircle2,
  Clock,
  RefreshCw,
  AlertCircle,
  Copy,
  Truck,
  ChevronRight,
  HelpCircle,
  ShieldCheck,
  Timer,
} from 'lucide-react'
import { formatRupiah } from '../lib/utils'
import { Button } from '../components/common/Button'
import { StatusBadge } from '../components/common/Badge'
import { QRISAdapter } from '../lib/payment/qrisAdapter'
import { supabase, isSupabaseConfigured } from '../lib/supabase'
import { Order, PaymentRecord } from '../types'

function formatCountdown(msRemaining: number): string {
  if (msRemaining <= 0) return '00:00'
  const totalSeconds = Math.floor(msRemaining / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export const Payment: React.FC = () => {
  const { orderId } = useParams<{ orderId: string }>()
  const [searchParams] = useSearchParams()
  const orderNumberParam = searchParams.get('orderNumber') || ''
  const methodParam = searchParams.get('method') || 'qris'

  const [order, setOrder] = useState<Order | null>(null)
  const [payment, setPayment] = useState<PaymentRecord | null>(null)
  const [checkingStatus, setCheckingStatus] = useState(false)
  const [regenerating, setRegenerating] = useState(false)
  const [copied, setCopied] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [remainingMs, setRemainingMs] = useState<number | null>(null)

  const fetchOrderDetails = useCallback(async () => {
    if (!orderId) return

    let foundOrder: Order | null = null
    let foundPayment: PaymentRecord | null = null

    if (isSupabaseConfigured()) {
      try {
        const { data: orderData, error: orderErr } = await supabase
          .from('orders')
          .select('*, order_items(*)')
          .eq('id', orderId)
          .single()

        if (!orderErr && orderData) {
          foundOrder = orderData
        }

        const { data: paymentData } = await supabase
          .from('payments')
          .select('*')
          .eq('order_id', orderId)
          .single()

        if (paymentData) {
          foundPayment = paymentData
        }
      } catch (err) {
        console.warn('Error fetching order from live DB, checking local store:', err)
      }
    }

    if (!foundOrder) {
      try {
        const localOrders: Order[] = JSON.parse(
          localStorage.getItem('calls_kitchen_local_orders') || '[]'
        )
        const found = localOrders.find(
          (o) => o.id === orderId || o.order_number === orderNumberParam
        )
        if (found) {
          foundOrder = found
          if (found.payment) {
            foundPayment = found.payment
          }
        }
      } catch {
        // Ignore
      }
    }

    if (foundOrder) setOrder(foundOrder)
    if (foundPayment) setPayment(foundPayment)
  }, [orderId, orderNumberParam])

  useEffect(() => {
    fetchOrderDetails()
  }, [fetchOrderDetails])

  const isPaid = order?.payment_status === 'paid' || payment?.status === 'paid'
  const isExpired = order?.payment_status === 'expired' || payment?.status === 'expired'
  const isCOD = (order?.payment_method || methodParam) === 'cod'
  const isSandbox = Boolean(payment?.payment_details?.is_sandbox)
  const expiryTime = payment?.payment_details?.expiry_time

  // Countdown timer untuk transaksi QRIS gateway dengan expiry_time
  useEffect(() => {
    if (!expiryTime || isPaid || isCOD) {
      setRemainingMs(null)
      return
    }

    const updateTimer = () => {
      const diff = new Date(expiryTime).getTime() - Date.now()
      setRemainingMs(Math.max(0, diff))
    }

    updateTimer()
    const interval = setInterval(updateTimer, 1000)
    return () => clearInterval(interval)
  }, [expiryTime, isPaid, isCOD])

  // Auto-polling status selama status masih pending
  useEffect(() => {
    if (!orderId || isPaid || isExpired || isCOD) return

    const poll = setInterval(async () => {
      const result = await QRISAdapter.checkPaymentStatus(orderId)
      if (result.isPaid) {
        setStatusMessage('Pembayaran QRIS telah terverifikasi otomatis oleh gateway!')
        setOrder((prev) =>
          prev ? { ...prev, payment_status: 'paid', status: 'processing' } : prev
        )
        setPayment((prev) => (prev ? { ...prev, status: 'paid' } : prev))
      } else if (result.status === 'expired') {
        setStatusMessage('Kode QRIS telah kedaluwarsa. Silakan buat QRIS baru.')
        setOrder((prev) => (prev ? { ...prev, payment_status: 'expired' } : prev))
        setPayment((prev) => (prev ? { ...prev, status: 'expired' } : prev))
      }
    }, 10000)

    return () => clearInterval(poll)
  }, [orderId, isPaid, isExpired, isCOD])

  const handleCheckStatus = async () => {
    if (!orderId) return
    setCheckingStatus(true)
    setStatusMessage(null)

    const result = await QRISAdapter.checkPaymentStatus(orderId)

    if (result.isPaid) {
      setStatusMessage(
        'Pembayaran QRIS telah terverifikasi lunas otomatis oleh payment gateway!'
      )
      setOrder((prev) =>
        prev ? { ...prev, payment_status: 'paid', status: 'processing' } : prev
      )
      setPayment((prev) => (prev ? { ...prev, status: 'paid' } : prev))
    } else if (result.status === 'expired') {
      setStatusMessage(result.message)
      setOrder((prev) => (prev ? { ...prev, payment_status: 'expired' } : prev))
      setPayment((prev) => (prev ? { ...prev, status: 'expired' } : prev))
    } else {
      setStatusMessage(result.message)
      await fetchOrderDetails()
    }

    setCheckingStatus(false)
  }

  const handleRegenerateQRIS = async () => {
    if (!orderId) return
    setRegenerating(true)
    setStatusMessage(null)
    const result = await QRISAdapter.regenerateGatewayQRIS(orderId)
    setStatusMessage(result.message)
    if (result.success) {
      await fetchOrderDetails()
    }
    setRegenerating(false)
  }

  const handleCopyOrderNumber = () => {
    const num = order?.order_number || orderNumberParam
    if (num) {
      navigator.clipboard.writeText(num)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }

  const orderNumber = order?.order_number || orderNumberParam
  const totalAmount = order?.total_amount || 0
  const qrString = payment?.payment_details?.qr_string
  const qrUrl = payment?.payment_details?.qr_url
  const countdownExpired = remainingMs !== null && remainingMs <= 0

  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 py-10 sm:py-16">
      {/* Top Breadcrumb */}
      <div className="flex items-center gap-2 text-xs font-semibold text-brown-500 mb-6">
        <Link to="/" className="hover:text-caramel-600">
          Beranda
        </Link>
        <ChevronRight className="w-3.5 h-3.5" />
        <Link to="/cart" className="hover:text-caramel-600">
          Keranjang
        </Link>
        <ChevronRight className="w-3.5 h-3.5" />
        <span className="text-brown-900">Pembayaran</span>
      </div>

      <div className="bg-white rounded-3xl p-4 sm:p-8 lg:p-10 border border-cream-300 shadow-lg space-y-6 sm:space-y-8">
        {/* Header Status Banner */}
        <div className="text-center space-y-2 pb-6 border-b border-cream-200">
          <div className="inline-flex items-center justify-center p-3 rounded-2xl bg-cream-100 mb-2">
            {isPaid ? (
              <CheckCircle2 className="w-12 h-12 text-emerald-600 animate-bounce" />
            ) : isCOD ? (
              <Truck className="w-12 h-12 text-brown-700" />
            ) : isExpired || countdownExpired ? (
              <AlertCircle className="w-12 h-12 text-red-500" />
            ) : (
              <Clock className="w-12 h-12 text-caramel-600 animate-pulse" />
            )}
          </div>

          <h1 className="text-2xl sm:text-3xl font-black text-brown-900">
            {isPaid
              ? 'Pembayaran Berhasil Diverifikasi!'
              : isCOD
              ? 'Pesanan COD Berhasil Dibuat'
              : isExpired || countdownExpired
              ? 'Kode QRIS Kedaluwarsa'
              : 'Menunggu Pembayaran QRIS Dinamis'}
          </h1>

          <p className="text-sm text-brown-600 max-w-md mx-auto">
            {isPaid
              ? 'Terima kasih! Pembayaran Anda telah terverifikasi lunas. Pesanan keripik sedang disiapkan dan akan segera dikirim.'
              : isCOD
              ? 'Silakan siapkan uang pas saat kurir mengantarkan pesanan keripik Anda.'
              : isExpired || countdownExpired
              ? 'Batas waktu pembayaran QRIS telah habis. Silakan buat kode QRIS baru untuk melanjutkan.'
              : 'Pindai kode QRIS dinamis di bawah. Nominal terisi otomatis dan status berubah lunas otomatis setelah pembayaran terverifikasi.'}
          </p>

          <div className="pt-2 flex flex-wrap items-center justify-center gap-2">
            <StatusBadge
              status={
                isPaid
                  ? 'paid'
                  : isCOD
                  ? 'unpaid'
                  : isExpired
                  ? 'expired'
                  : 'pending'
              }
              type="payment"
            />
            <StatusBadge status={order?.status || 'confirmed'} type="order" />
            {!isCOD && isSandbox && (
              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-900 border border-amber-300">
                SANDBOX / MODE UJI
              </span>
            )}
          </div>
        </div>

        {/* Order Details Summary Box */}
        <div className="bg-cream-50 rounded-2xl p-5 border border-cream-200 space-y-3">
          <div className="flex items-center justify-between text-xs sm:text-sm">
            <span className="text-brown-500 font-semibold">Nomor Pesanan</span>
            <div className="flex items-center gap-2">
              <span className="font-mono font-extrabold text-brown-900">{orderNumber}</span>
              <button
                onClick={handleCopyOrderNumber}
                className="p-1 text-brown-400 hover:text-caramel-600 rounded transition-colors"
                title="Salin nomor pesanan"
              >
                <Copy className="w-3.5 h-3.5" />
              </button>
              {copied && (
                <span className="text-[10px] text-emerald-600 font-bold">Disalin!</span>
              )}
            </div>
          </div>

          {totalAmount > 0 && (
            <div className="flex items-center justify-between text-xs sm:text-sm">
              <span className="text-brown-500 font-semibold">Total Tagihan</span>
              <span className="text-xl font-black text-caramel-600">
                {formatRupiah(totalAmount)}
              </span>
            </div>
          )}

          {payment?.gateway_reference && (
            <div className="flex items-center justify-between text-xs">
              <span className="text-brown-500 font-semibold">Referensi Transaksi</span>
              <span className="font-mono text-brown-700 truncate max-w-[200px]">
                {payment.gateway_reference}
              </span>
            </div>
          )}

          {order?.recipient_name && (
            <div className="flex items-start justify-between text-xs pt-2 border-t border-cream-200 text-brown-600">
              <span className="font-semibold text-brown-500">Penerima &amp; Alamat</span>
              <span className="text-right max-w-xs font-medium">
                {order.recipient_name} ({order.recipient_phone})
                <br />
                {order.shipping_address}
              </span>
            </div>
          )}
        </div>

        {/* QRIS Display Section */}
        {!isCOD && !isPaid && (
          <div className="space-y-6">
            <div className="flex flex-col items-center justify-center p-6 bg-cream-100/60 rounded-3xl border border-cream-300">
              {/* Countdown Timer */}
              {remainingMs !== null && !countdownExpired && (
                <div className="mb-4 inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-amber-100 border border-amber-300 text-amber-900 text-xs font-bold">
                  <Timer className="w-4 h-4 text-amber-700" />
                  <span>Berlaku selama {formatCountdown(remainingMs)}</span>
                </div>
              )}

              {/* QR Display */}
              {isExpired || countdownExpired ? (
                <div className="bg-white p-8 rounded-2xl border border-red-200 text-center space-y-3 max-w-xs">
                  <AlertCircle className="w-10 h-10 text-red-500 mx-auto" />
                  <p className="text-xs text-brown-700 font-semibold">
                    Kode QRIS ini sudah melewati batas waktu pembayaran.
                  </p>
                  <Button
                    onClick={handleRegenerateQRIS}
                    isLoading={regenerating}
                    variant="primary"
                    size="sm"
                    className="w-full font-bold"
                  >
                    Buat Ulang QRIS Dinamis
                  </Button>
                </div>
              ) : qrString ? (
                <div className="bg-white p-5 rounded-2xl shadow-md border border-cream-300">
                  <QRCodeSVG
                    value={qrString}
                    size={240}
                    level="M"
                    includeMargin={true}
                    className="rounded-lg"
                  />
                </div>
              ) : qrUrl ? (
                <div className="bg-white p-4 rounded-2xl shadow-md border border-cream-300">
                  <img
                    src={qrUrl}
                    alt="QRIS Dinamis Calls Kitchen"
                    className="w-60 h-60 object-contain rounded-lg"
                  />
                </div>
              ) : (
                <div className="bg-white p-8 rounded-2xl border border-cream-300 text-center space-y-3 max-w-xs">
                  <AlertCircle className="w-10 h-10 text-amber-500 mx-auto" />
                  <p className="text-xs text-brown-700 font-semibold">
                    Kode QRIS belum tersedia. Silakan coba buat ulang QRIS dinamis.
                  </p>
                  <Button
                    onClick={handleRegenerateQRIS}
                    isLoading={regenerating}
                    variant="primary"
                    size="sm"
                    className="w-full font-bold"
                  >
                    Buat Ulang QRIS Dinamis
                  </Button>
                </div>
              )}

              {/* Badge Info */}
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-brown-800 bg-white px-3 py-1.5 rounded-xl border border-cream-300">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                  <span>
                    QRIS Dinamis Otomatis ({payment?.payment_details?.provider || 'Midtrans'})
                  </span>
                </span>
              </div>

              <p className="mt-2 text-[11px] text-brown-500 text-center max-w-sm">
                Nominal <strong>{formatRupiah(totalAmount)}</strong> sudah tertanam otomatis di
                dalam kode QRIS. Anda tidak perlu mengetik nominal manual.
              </p>
            </div>

            {/* Step-by-Step Payment Instructions */}
            <div className="space-y-3 bg-white p-5 rounded-2xl border border-cream-200">
              <h3 className="text-sm font-bold text-brown-900 flex items-center gap-2">
                <HelpCircle className="w-4 h-4 text-caramel-600" />
                <span>Petunjuk Pembayaran QRIS Dinamis</span>
              </h3>
              <ol className="list-decimal list-inside space-y-1.5 text-xs text-brown-600 leading-relaxed">
                <li>
                  Buka aplikasi mobile banking atau e-wallet Anda (BCA, Mandiri, BRI, GoPay,
                  ShopeePay, Dana, dll).
                </li>
                <li>
                  Pilih menu <strong>Pindai / Scan QRIS</strong>.
                </li>
                <li>Arahkan kamera ke kode QRIS di atas.</li>
                <li>
                  Periksa bahwa nominal <strong>{formatRupiah(totalAmount)}</strong> sudah terisi
                  otomatis dan nama merchant benar.
                </li>
                <li>Selesaikan transaksi dengan memasukkan PIN aplikasi Anda.</li>
                <li>
                  Status pembayaran akan diperbarui otomatis dalam beberapa detik setelah transaksi
                  terverifikasi.
                </li>
              </ol>
            </div>

            {/* Check Status Action */}
            <div className="space-y-3 pt-2">
              <Button
                onClick={handleCheckStatus}
                isLoading={checkingStatus}
                variant="primary"
                size="lg"
                className="w-full text-xs sm:text-sm font-bold"
                leftIcon={<RefreshCw className="w-4 h-4" />}
              >
                Periksa Status Pembayaran
              </Button>

              {statusMessage && (
                <div className="p-3 bg-blue-50 text-blue-800 rounded-xl text-xs font-medium text-center border border-blue-200">
                  {statusMessage}
                </div>
              )}
            </div>
          </div>
        )}

        {/* COD Section */}
        {isCOD && !isPaid && (
          <div className="space-y-6">
            <div className="p-6 bg-brown-50 rounded-2xl border border-brown-200 space-y-3">
              <h3 className="font-black text-brown-900 text-sm flex items-center gap-2">
                <Truck className="w-5 h-5 text-brown-700" />
                <span>Ketentuan Cash on Delivery (COD)</span>
              </h3>
              <ul className="list-disc list-inside space-y-1.5 text-xs text-brown-700 leading-relaxed">
                <li>
                  Pesanan telah dicatat dengan status pembayaran <strong>Belum Dibayar</strong>.
                </li>
                <li>
                  Mohon siapkan uang tunai pas sebesar{' '}
                  <strong>{formatRupiah(totalAmount)}</strong> saat kurir tiba.
                </li>
                <li>Kurir akan menyerahkan paket keripik dan menerima uang tunai Anda.</li>
                <li>
                  Setelah uang diterima, admin Calls Kitchen akan mencatat pembayaran sebagai{' '}
                  <strong>Lunas</strong>.
                </li>
              </ul>
            </div>

            <div className="flex flex-col sm:flex-row gap-3">
              <Link
                to="/profile"
                className="flex-1 text-center py-3 px-4 rounded-xl font-bold text-sm bg-caramel-500 text-white shadow-sm hover:bg-caramel-600 transition-colors"
              >
                Lihat Riwayat Pesanan Saya
              </Link>
              <Link
                to="/catalog"
                className="flex-1 text-center py-3 px-4 rounded-xl font-bold text-sm bg-cream-200 text-brown-800 hover:bg-cream-300 transition-colors"
              >
                Kembali ke Katalog
              </Link>
            </div>
          </div>
        )}

        {/* Paid Success Actions */}
        {isPaid && (
          <div className="space-y-4 text-center">
            <div className="flex flex-col sm:flex-row gap-3">
              <Link
                to="/profile"
                className="flex-1 text-center py-3.5 px-4 rounded-xl font-bold text-sm bg-caramel-500 text-white shadow-md hover:bg-caramel-600 transition-colors"
              >
                Lihat Status di Riwayat Pesanan
              </Link>
              <Link
                to="/catalog"
                className="flex-1 text-center py-3.5 px-4 rounded-xl font-bold text-sm bg-cream-200 text-brown-800 hover:bg-cream-300 transition-colors"
              >
                Belanja Camilan Lainnya
              </Link>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
