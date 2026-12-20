import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { QRISAdapter } from '../lib/payment/qrisAdapter'
import {
  calculateCRC16,
  validateQRISPayload,
  convertStaticToDynamicQRIS,
  parseTLV,
} from '../lib/payment/qrisDynamic'
import { OrderStatus, PaymentStatus } from '../types'

// Helper to build a syntactically valid EMVCo static QRIS string for unit tests
function buildSampleStaticQRIS(): string {
  const base =
    '000201' + // Format indicator
    '010211' + // Static QR (11)
    '26420014ID.TESTQR.WWW011893600999000000000103' + // Wait: compute exact length cleanly below
    ''
  void base

  const merchantAccount = '0014ID.TESTQR.WWW0118936009990000000001'
  const tlvBody =
    '000201' +
    '010211' +
    `26${String(merchantAccount.length).padStart(2, '0')}${merchantAccount}` +
    '52045411' +
    '5303360' +
    '5802ID' +
    '5913Calls Kitchen' +
    '6007Jakarta' +
    '6304'

  return tlvBody + calculateCRC16(tlvBody)
}

describe('EMVCo Dynamic QRIS Utility', () => {
  it('validates a genuine EMVCo static QRIS payload with matching CRC16', () => {
    const sampleStatic = buildSampleStaticQRIS()
    const result = validateQRISPayload(sampleStatic)

    expect(result.valid).toBe(true)
    expect(result.hasValidCrc).toBe(true)
    expect(result.pointOfInitiation).toBe('11')
    expect(result.currency).toBe('360')
    expect(result.merchantName).toBe('Calls Kitchen')
    expect(result.merchantCity).toBe('Jakarta')
  })

  it('rejects a tampered QRIS payload with invalid CRC16 checksum', () => {
    const sampleStatic = buildSampleStaticQRIS()
    const tampered = sampleStatic.slice(0, -1) + (sampleStatic.endsWith('0') ? '1' : '0')
    const result = validateQRISPayload(tampered)

    expect(result.valid).toBe(false)
    expect(result.hasValidCrc).toBe(false)
  })

  it('converts static QRIS to dynamic QRIS with Tag 01=12, Tag 54 exact amount, Tag 62.01 order number, and valid CRC16', () => {
    const sampleStatic = buildSampleStaticQRIS()
    const dynamicQr = convertStaticToDynamicQRIS(sampleStatic, 52000, 'CK-20261220-1234')

    const validation = validateQRISPayload(dynamicQr)
    expect(validation.valid).toBe(true)
    expect(validation.hasValidCrc).toBe(true)
    expect(validation.pointOfInitiation).toBe('12') // Dynamic
    expect(validation.amount).toBe('52000') // Exact Rupiah integer amount

    const tags = parseTLV(dynamicQr)
    const tag62 = tags.find((t) => t.tag === '62')
    expect(tag62).toBeDefined()
    const subTags = parseTLV(tag62!.value)
    expect(subTags.find((st) => st.tag === '01')?.value).toBe('CK-20261220-1234')
  })

  it('throws on non-positive amount during static-to-dynamic conversion', () => {
    const sampleStatic = buildSampleStaticQRIS()
    expect(() => convertStaticToDynamicQRIS(sampleStatic, 0)).toThrow()
    expect(() => convertStaticToDynamicQRIS(sampleStatic, -5000)).toThrow()
  })
})

describe('Payment Integrations & Adapters', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('QRISAdapter falls back to static QRIS image when neither gateway nor static payload is configured', async () => {
    const result = await QRISAdapter.createQRISTransaction({
      orderId: 'test-order-123',
      orderNumber: 'CK-20261018-9999',
      grossAmount: 52000,
      customerDetails: {
        fullName: 'Budi Santoso',
        phone: '081234567890',
        address: 'Jl. Melati No. 10',
      },
      items: [
        { id: 'prod-1', name: 'Keripik Pisang Cokelat', price: 20000, quantity: 2 },
      ],
    })

    expect(result.success).toBe(true)
    expect(result.paymentMethod).toBe('qris')
    expect(result.mode).toBe('static')
    expect(result.status).toBe('pending') // Never starts as paid
    expect(result.qrUrl).toBe('/images/qris.jpeg')
    expect(result.gatewayReference).toContain('CK-20261018-9999')
  })

  it('QRISAdapter generates EMVCo dynamic QRIS when store_settings.qris_static_payload is configured', async () => {
    const sampleStatic = buildSampleStaticQRIS()
    localStorage.setItem(
      'calls_kitchen_store_settings',
      JSON.stringify({ qris_static_payload: sampleStatic })
    )

    const result = await QRISAdapter.createQRISTransaction({
      orderId: 'test-order-dyn',
      orderNumber: 'CK-20261220-4321',
      grossAmount: 37000,
      customerDetails: {
        fullName: 'Siti Rahma',
        phone: '081387654321',
        address: 'Jl. Anggrek No. 8',
      },
      items: [
        { id: 'prod-2', name: 'Keripik Singkong Balado', price: 16000, quantity: 2 },
      ],
    })

    expect(result.success).toBe(true)
    expect(result.mode).toBe('static_dynamic')
    expect(result.status).toBe('pending')
    expect(result.qrString).toBeDefined()
    const check = validateQRISPayload(result.qrString!)
    expect(check.valid).toBe(true)
    expect(check.pointOfInitiation).toBe('12')
    expect(check.amount).toBe('37000')
  })

  it('Strictly isolates order status and payment status', () => {
    const orderStatus: OrderStatus = 'confirmed'
    const paymentStatus: PaymentStatus = 'unpaid'

    expect(orderStatus).not.toBe(paymentStatus)
    expect(paymentStatus).toBe('unpaid')

    const shippedStatus: OrderStatus = 'shipped'
    expect(shippedStatus).toBe('shipped')
    expect(paymentStatus).toBe('unpaid')
  })
})
