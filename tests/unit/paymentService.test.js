import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { PluginStore } from '../../src/storage/store.js'
import { BlinkShopifyPaymentService } from '../../src/services/paymentService.js'

describe('BlinkShopifyPaymentService', () => {
  it('creates Stablesats USD invoice, reuses active invoice, and marks Shopify paid idempotently', async () => {
    const store = new PluginStore()
    store.upsertShop('demo-store.myshopify.com', {
      accountType: 'custodial',
      walletType: 'stablesats',
      blinkEnv: 'blink',
      blinkApiKey: 'blink_test_123',
      shopifyAccessToken: 'shpat_test_123'
    })

    let blinkStatus = 'PENDING'
    let markPaidCalls = 0
    let createCalls = 0

    const fakeFetch = async (url, init) => {
      const body = JSON.parse(init.body)
      if (url.includes('api.blink.sv')) {
        if (body.query.includes('currencyConversionEstimation')) {
          return { ok: true, status: 200, async json () { return { data: { currencyConversionEstimation: { usdCentAmount: 1999, btcSatAmount: 21000 } } } } }
        }
        if (body.query.includes('Wallets')) {
          return { ok: true, status: 200, async json () { return { data: { me: { defaultAccount: { wallets: [{ id: 'w-btc', walletCurrency: 'BTC' }, { id: 'w-usd', walletCurrency: 'USD' }] } } } } } }
        }
        if (body.query.includes('LnUsdInvoiceCreate')) {
          createCalls++
          return {
            ok: true,
            status: 200,
            async json () {
              return {
                data: {
                  lnUsdInvoiceCreate: {
                    errors: [],
                    invoice: {
                      paymentHash: 'ph_stablesats_1',
                      paymentRequest: 'lnbc210u1...',
                      paymentStatus: 'PENDING',
                      satoshis: 21000,
                      createdAt: new Date().toISOString()
                    }
                  }
                }
              }
            }
          }
        }
        if (body.query.includes('lnInvoicePaymentStatusByHash')) {
          return { ok: true, status: 200, async json () { return { data: { lnInvoicePaymentStatusByHash: { paymentHash: 'ph_stablesats_1', status: blinkStatus } } } } }
        }
      }

      if (body.query.includes('GetOrder')) {
        return {
          ok: true,
          status: 200,
          async json () {
            return {
              data: {
                order: {
                  id: 'gid://shopify/Order/5001',
                  name: '#1001',
                  displayFinancialStatus: 'PENDING',
                  totalOutstandingSet: { shopMoney: { amount: '19.99', currencyCode: 'USD' } }
                }
              }
            }
          }
        }
      }

      if (url.includes('OrderMarkAsPaid') || body.query.includes('OrderMarkAsPaid')) {
        markPaidCalls++
        return { ok: true, status: 200, async json () { return { data: { orderMarkAsPaid: { order: { id: 'gid://shopify/Order/5001', displayFinancialStatus: 'PAID' }, userErrors: [] } } } } }
      }

      throw new Error(`Unexpected fetch URL: ${url}`)
    }

    const svc = new BlinkShopifyPaymentService({ store, fetchImpl: fakeFetch })

    // Spoofed lower amount must be rejected when shop has shopifyAccessToken
    await assert.rejects(
      () => svc.createOrGetOrderInvoice({
        shop: 'demo-store.myshopify.com',
        orderId: '5001',
        amount: '0.01',
        currency: 'USD'
      }),
      /does not match authoritative Shopify order total/
    )
    assert.equal(createCalls, 0)

    const inv1 = await svc.createOrGetOrderInvoice({
      shop: 'demo-store.myshopify.com',
      orderId: '5001',
      orderName: '#1001',
      amount: '19.99',
      currency: 'USD'
    })
    assert.equal(inv1.walletCurrency, 'USD')
    assert.equal(inv1.usdCents, 1999)
    assert.equal(inv1.checkoutUrl, 'https://pay.blink.sv/checkout/ph_stablesats_1')

    // Second call reuses existing PENDING invoice without creating a duplicate
    const inv2 = await svc.createOrGetOrderInvoice({
      shop: 'demo-store.myshopify.com',
      orderId: '5001',
      orderName: '#1001',
      amount: '19.99',
      currency: 'USD'
    })
    assert.equal(inv2.paymentHash, 'ph_stablesats_1')
    assert.equal(createCalls, 1)

    // Webhook arrives before Blink confirms PAID -> should not mark paid
    const unpaidHook = await svc.handleBlinkWebhook({ transaction: { initiationVia: { paymentHash: 'ph_stablesats_1' } } })
    assert.equal(unpaidHook.shopifyMarkedPaid, false)
    assert.equal(markPaidCalls, 0)

    // Blink confirms PAID -> concurrent webhook + poll should mark Shopify paid exactly once
    blinkStatus = 'PAID'
    const [resA, resB] = await Promise.all([
      svc.handleBlinkWebhook({ transaction: { initiationVia: { paymentHash: 'ph_stablesats_1' } } }),
      svc.checkOrderSettlement('demo-store.myshopify.com', '5001')
    ])
    assert.equal(resA.shopifyMarkedPaid, true)
    assert.equal(resB.shopifyMarkedPaid, true)
    assert.equal(markPaidCalls, 1)
  })
})
