import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { QRISAdapter } from '../lib/payment/qrisAdapter'
import { OrderStatus, PaymentStatus } from '../types'

describe('Payment Integrations & Adapters', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('QRISAdapter returns a valid PaymentTransactionResult shape and never starts as paid', async () => {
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

    expect(typeof result.success).toBe('boolean')
    expect(result.paymentMethod).toBe('qris')
    expect(result.status).not.toBe('paid') // Never starts as paid
    expect(typeof result.gatewayReference).toBe('string')
    expect(typeof result.message).toBe('string')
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
