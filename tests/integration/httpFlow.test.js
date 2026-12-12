import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PluginStore } from '../../src/storage/store.js'
import { BlinkShopifyPaymentService } from '../../src/services/paymentService.js'
import { createAppServer } from '../../src/server/app.js'

/**
 * In-process Node HTTP request/response dispatcher for `http.Server` instances.
 * Exercises full `req` streaming (`readRawBody`), headers, redirects, and `res` output
 * without opening TCP sockets (works in restricted sandbox environments).
 */
function dispatchToHttpServer (server, method, pathWithQuery, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = new PassThrough()
    req.method = method.toUpperCase()
    req.url = pathWithQuery
    req.headers = { host: '127.0.0.1' }
    for (const [k, v] of Object.entries(headers || {})) {
      req.headers[k.toLowerCase()] = v
    }

    const res = new EventEmitter()
    res.statusCode = 200
    res._headers = {}
    res.setHeader = (name, value) => { res._headers[name.toLowerCase()] = value }
    res.getHeader = (name) => res._headers[name.toLowerCase()]
    res.writeHead = (code, hdrs = {}) => {
      res.statusCode = code
      for (const [k, v] of Object.entries(hdrs)) {
        res._headers[k.toLowerCase()] = v
      }
    }
    const chunks = []
    res.write = (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))) }
    const onError = (err) => reject(err)
    res.end = (chunk) => {
      server.removeListener('error', onError)
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      const text = Buffer.concat(chunks).toString('utf8')
      resolve({
        status: res.statusCode,
        headers: {
          get: (name) => res._headers[name.toLowerCase()] ?? null
        },
        text: async () => text,
        json: async () => JSON.parse(text)
      })
    }

    server.once('error', onError)
    server.emit('request', req, res)

    if (body !== null && body !== undefined) {
      req.write(Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'))
    }
    req.end()
  })
}

describe('End-to-End Blink for Shopify HTTP Integration', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blink-shopify-test-'))

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('completes OAuth, merchant config, BTC invoice, Svix webhook settlement, orderMarkAsPaid, and uninstall cleanup', async () => {
    let invoiceStatus = 'PENDING'
    const shopifyCalls = []
    const mockBlinkOrigin = 'https://blink-mock.example'
    const mockShopifyOrigin = 'https://e2e-shop.myshopify.com'

    const routedFetch = async (url, init = {}) => {
      const target = String(url)
      const body = init.body ? String(init.body) : ''

      if (target.startsWith(mockBlinkOrigin)) {
        const parsed = JSON.parse(body || '{}')
        let payload
        if (parsed.query.includes('authorization')) {
          payload = { data: { authorization: { scopes: ['READ', 'RECEIVE'] } } }
        } else if (parsed.query.includes('Wallets')) {
          payload = { data: { me: { defaultAccount: { wallets: [{ id: 'btc-1', walletCurrency: 'BTC' }, { id: 'usd-1', walletCurrency: 'USD' }] } } } }
        } else if (parsed.query.includes('currencyConversionEstimation')) {
          payload = { data: { currencyConversionEstimation: { usdCentAmount: 5000, btcSatAmount: 52000 } } }
        } else if (parsed.query.includes('lnInvoiceCreate')) {
          payload = {
            data: {
              lnInvoiceCreate: {
                errors: [],
                invoice: {
                  paymentHash: 'e2e_hash_001',
                  paymentRequest: 'lnbc520u1testinvoice',
                  paymentStatus: 'PENDING',
                  satoshis: 52000,
                  createdAt: new Date().toISOString()
                }
              }
            }
          }
        } else if (parsed.query.includes('lnInvoicePaymentStatusByHash')) {
          payload = {
            data: { lnInvoicePaymentStatusByHash: { paymentHash: 'e2e_hash_001', status: invoiceStatus } }
          }
        } else {
          payload = { errors: [{ message: 'Unhandled mock query' }] }
        }
        return {
          ok: true,
          status: 200,
          json: async () => payload,
          text: async () => JSON.stringify(payload)
        }
      }

      if (target.startsWith(mockShopifyOrigin)) {
        shopifyCalls.push({ url: target, body })
        let payload
        if (target.endsWith('/admin/oauth/access_token')) {
          payload = { access_token: 'shpat_e2e_token', scope: 'read_orders,write_orders' }
        } else {
          const parsed = JSON.parse(body || '{}')
          if (parsed.query.includes('OrderMarkAsPaid')) {
            payload = {
              data: { orderMarkAsPaid: { order: { id: parsed.variables.input.id, displayFinancialStatus: 'PAID' }, userErrors: [] } }
            }
          } else {
            payload = {
              data: {
                order: {
                  id: 'gid://shopify/Order/9001',
                  name: '#9001',
                  displayFinancialStatus: 'PENDING',
                  totalOutstandingSet: { shopMoney: { amount: '50.00', currencyCode: 'USD' } }
                }
              }
            }
          }
        }
        return {
          ok: true,
          status: 200,
          json: async () => payload,
          text: async () => JSON.stringify(payload)
        }
      }

      throw new Error(`Unexpected outbound fetch URL in test: ${target}`)
    }

    const apiSecret = 'shpss_e2e_secret'
    const store = new PluginStore({ filePath: path.join(tmpDir, 'store.json') })
    const paymentService = new BlinkShopifyPaymentService({
      store,
      fetchImpl: routedFetch,
      shopifyBaseUrlOverride: mockShopifyOrigin
    })
    const config = {
      port: 0,
      host: '127.0.0.1',
      appUrl: 'https://blink-shopify.example',
      shopifyApiKey: 'key_123',
      shopifyApiSecret: apiSecret,
      shopifyScopes: 'read_orders,write_orders',
      shopifyApiVersion: '2025-10',
      blinkWebhookToleranceSeconds: 300
    }
    const appServer = createAppServer({
      config,
      store,
      paymentService,
      fetchImpl: routedFetch,
      oauthBaseUrlOverride: mockShopifyOrigin
    })

    // 0. Health & Admin UI render
    const healthRes = await dispatchToHttpServer(appServer, 'GET', '/health')
    assert.equal(healthRes.status, 200)
    assert.equal((await healthRes.json()).ok, true)

    // 1. OAuth install -> callback with valid HMAC
    const authRes = await dispatchToHttpServer(appServer, 'GET', '/auth?shop=e2e-shop.myshopify.com')
    assert.equal(authRes.status, 302)
    const state = new URL(authRes.headers.get('location')).searchParams.get('state')

    const cbParams = new URLSearchParams({
      code: 'oauth_code_1',
      shop: 'e2e-shop.myshopify.com',
      state,
      timestamp: '1765000000'
    })
    const sorted = [...cbParams.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('&')
    cbParams.set('hmac', crypto.createHmac('sha256', apiSecret).update(sorted).digest('hex'))
    const cbRes = await dispatchToHttpServer(appServer, 'GET', `/auth/callback?${cbParams.toString()}`)
    assert.equal(cbRes.status, 302)

    // 2. Save & verify merchant Blink config
    const rawWhsec = crypto.randomBytes(32)
    const whsec = `whsec_${rawWhsec.toString('base64')}`

    const verifyRes = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/merchant/verify',
      { 'content-type': 'application/json' },
      JSON.stringify({
        shop: 'e2e-shop.myshopify.com',
        accountType: 'custodial',
        blinkApiKey: 'blink_secret_e2e_key',
        blinkApiUrlOverride: `${mockBlinkOrigin}/graphql`
      })
    )
    assert.equal(verifyRes.status, 200)
    assert.equal((await verifyRes.json()).valid, true)

    const saveRes = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/merchant/config',
      { 'content-type': 'application/json' },
      JSON.stringify({
        shop: 'e2e-shop.myshopify.com',
        accountType: 'custodial',
        walletType: 'bitcoin',
        blinkApiKey: 'blink_secret_e2e_key',
        blinkWebhookSecret: whsec,
        blinkApiUrlOverride: `${mockBlinkOrigin}/graphql`,
        blinkPayUrlOverride: 'https://pay.blink.sv'
      })
    )
    assert.equal(saveRes.status, 200)

    const getCfg = await (await dispatchToHttpServer(appServer, 'GET', '/api/merchant/config?shop=e2e-shop.myshopify.com')).json()
    assert.equal(getCfg.hasBlinkApiKey, true)
    assert.ok(!JSON.stringify(getCfg).includes('blink_secret_e2e_key'))

    // 3. Create invoice via Checkout Extension API
    const invRes = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/checkout/invoice',
      { 'content-type': 'application/json' },
      JSON.stringify({
        shop: 'e2e-shop.myshopify.com',
        orderId: '9001',
        orderName: '#9001',
        amount: '50.00',
        currency: 'USD'
      })
    )
    assert.equal(invRes.status, 200)
    const invJson = await invRes.json()
    assert.equal(invJson.paymentHash, 'e2e_hash_001')
    assert.equal(invJson.satoshis, 52000)

    // 4. Hosted checkout page & Admin UI render safely
    const pageHtml = await (await dispatchToHttpServer(appServer, 'GET', '/checkout/e2e-shop.myshopify.com/9001')).text()
    assert.ok(pageHtml.includes('lnbc520u1testinvoice'))
    const adminHtml = await (await dispatchToHttpServer(appServer, 'GET', '/?shop=e2e-shop.myshopify.com')).text()
    assert.ok(adminHtml.includes('Blink Bitcoin &amp; Lightning Settings'))

    // 5. Offsite Payments Session endpoint returns Blink checkout redirect URL
    const psRes = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/payments/session',
      { 'content-type': 'application/json', 'shopify-shop-domain': 'e2e-shop.myshopify.com' },
      JSON.stringify({ gid: '9001', id: '9001', amount: '50.00', currency: 'USD' })
    )
    assert.equal(psRes.status, 200)
    assert.ok((await psRes.json()).redirect_url.includes('https://pay.blink.sv/checkout/e2e_hash_001'))

    // 6. Reject unauthenticated / forged Blink webhook
    const webhookBody = JSON.stringify({ transaction: { initiationVia: { paymentHash: 'e2e_hash_001' } } })
    const badHookRes = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/webhooks/blink',
      { 'content-type': 'application/json', 'svix-id': 'm1', 'svix-timestamp': '1', 'svix-signature': 'v1,bad' },
      webhookBody
    )
    assert.equal(badHookRes.status, 401)

    // 7. Valid Svix webhook triggers live Blink status check -> Shopify orderMarkAsPaid
    invoiceStatus = 'PAID'
    const nowSec = Math.floor(Date.now() / 1000)
    const msgId = 'msg_e2e_1'
    const svixSig = crypto.createHmac('sha256', rawWhsec).update(`${msgId}.${nowSec}.${webhookBody}`).digest('base64')
    const okHookRes = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/webhooks/blink',
      {
        'content-type': 'application/json',
        'svix-id': msgId,
        'svix-timestamp': String(nowSec),
        'svix-signature': `v1,${svixSig}`
      },
      webhookBody
    )
    assert.equal(okHookRes.status, 200)
    const hookJson = await okHookRes.json()
    assert.equal(hookJson.status, 'PAID')
    assert.equal(hookJson.shopifyMarkedPaid, true)
    assert.ok(shopifyCalls.some((c) => c.body.includes('OrderMarkAsPaid')))

    // 8. Polling confirms PAID
    const statusJson = await (await dispatchToHttpServer(appServer, 'GET', '/api/checkout/status?shop=e2e-shop.myshopify.com&orderId=9001')).json()
    assert.equal(statusJson.status, 'PAID')
    assert.equal(statusJson.shopifyMarkedPaid, true)

    // 9. Shopify app/uninstalled webhook with valid HMAC removes shop credentials
    const uninstallBody = JSON.stringify({ id: 1 })
    const shopifyHmac = crypto.createHmac('sha256', apiSecret).update(uninstallBody).digest('base64')
    const uninstallRes = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/webhooks/shopify',
      {
        'content-type': 'application/json',
        'x-shopify-topic': 'app/uninstalled',
        'x-shopify-shop-domain': 'e2e-shop.myshopify.com',
        'x-shopify-hmac-sha256': shopifyHmac
      },
      uninstallBody
    )
    assert.equal(uninstallRes.status, 200)
    const deletedRes = await dispatchToHttpServer(appServer, 'GET', '/api/merchant/config?shop=e2e-shop.myshopify.com')
    assert.equal(deletedRes.status, 404)
  })
})
