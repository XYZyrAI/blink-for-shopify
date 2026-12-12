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

function makeSessionJwt ({ shop, apiKey, apiSecret }) {
  const nowSec = Math.floor(Date.now() / 1000)
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({
    aud: apiKey,
    dest: `https://${shop}`,
    exp: nowSec + 300,
    nbf: nowSec - 10
  })).toString('base64url')
  const sig = crypto.createHmac('sha256', apiSecret).update(`${header}.${payload}`).digest('base64url')
  return `${header}.${payload}.${sig}`
}

describe('End-to-End Blink for Shopify HTTP Integration', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blink-shopify-test-'))

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('enforces merchant auth, rejects spoofed checkout amounts, settles via Svix webhook, and cleans up on uninstall', async () => {
    let invCounter = 0
    const invoiceStatuses = new Map()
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
          invCounter += 1
          const hash = `e2e_hash_00${invCounter}`
          invoiceStatuses.set(hash, 'PENDING')
          payload = {
            data: {
              lnInvoiceCreate: {
                errors: [],
                invoice: {
                  paymentHash: hash,
                  paymentRequest: `lnbc520u1testinvoice${invCounter}`,
                  paymentStatus: 'PENDING',
                  satoshis: 52000,
                  createdAt: new Date().toISOString()
                }
              }
            }
          }
        } else if (parsed.query.includes('lnInvoicePaymentStatusByHash')) {
          const hash = parsed.variables?.input?.paymentHash
          payload = {
            data: { lnInvoicePaymentStatusByHash: { paymentHash: hash, status: invoiceStatuses.get(hash) || 'PENDING' } }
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
          } else if (parsed.query.includes('PaymentSessionResolve')) {
            payload = {
              data: { paymentSessionResolve: { paymentSession: { id: parsed.variables.id, state: { code: 'RESOLVED' } }, userErrors: [] } }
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

    const apiKey = 'key_123'
    const apiSecret = 'shpss_e2e_secret'
    const store = new PluginStore({ filePath: path.join(tmpDir, 'store.json') })
    const paymentService = new BlinkShopifyPaymentService({
      store,
      fetchImpl: routedFetch,
      shopifyBaseUrlOverride: mockShopifyOrigin,
      blinkApiUrlOverride: `${mockBlinkOrigin}/graphql`,
      blinkPayUrlOverride: 'https://pay.blink.sv'
    })
    const config = {
      port: 0,
      host: '127.0.0.1',
      appUrl: 'https://blink-shopify.example',
      shopifyApiKey: apiKey,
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

    // 0. Health check
    const healthRes = await dispatchToHttpServer(appServer, 'GET', '/health')
    assert.equal(healthRes.status, 200)
    assert.equal((await healthRes.json()).ok, true)

    // 1. OAuth install -> callback with valid HMAC mints HttpOnly session cookie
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
    const setCookie = cbRes.headers.get('set-cookie')
    assert.ok(setCookie && setCookie.includes('blink_shop_session='))
    const sessionCookie = setCookie.split(';')[0]

    // 2. Security check: unauthenticated & cross-shop merchant endpoints MUST be rejected
    const unauthGet = await dispatchToHttpServer(appServer, 'GET', '/api/merchant/config?shop=e2e-shop.myshopify.com')
    assert.equal(unauthGet.status, 401)
    const unauthPost = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/merchant/config',
      { 'content-type': 'application/json' },
      JSON.stringify({ shop: 'e2e-shop.myshopify.com', blinkApiKey: 'attacker_key' })
    )
    assert.equal(unauthPost.status, 401)
    const unauthVerify = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/merchant/verify',
      { 'content-type': 'application/json' },
      JSON.stringify({ shop: 'e2e-shop.myshopify.com', blinkApiKey: 'attacker_key' })
    )
    assert.equal(unauthVerify.status, 401)

    const crossShopJwt = makeSessionJwt({ shop: 'attacker.myshopify.com', apiKey, apiSecret })
    const crossShopPost = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/merchant/config',
      { 'content-type': 'application/json', authorization: `Bearer ${crossShopJwt}` },
      JSON.stringify({ shop: 'e2e-shop.myshopify.com', blinkApiKey: 'attacker_key' })
    )
    assert.equal(crossShopPost.status, 403)

    // 3. Authenticated merchant verify & config (via session cookie + App Bridge JWT), ignoring token injection
    const rawWhsec = crypto.randomBytes(32)
    const whsec = `whsec_${rawWhsec.toString('base64')}`

    const verifyRes = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/merchant/verify',
      { 'content-type': 'application/json', cookie: sessionCookie },
      JSON.stringify({
        shop: 'e2e-shop.myshopify.com',
        accountType: 'custodial',
        blinkApiKey: 'blink_secret_e2e_key'
      })
    )
    assert.equal(verifyRes.status, 200)
    assert.equal((await verifyRes.json()).valid, true)

    const shopJwt = makeSessionJwt({ shop: 'e2e-shop.myshopify.com', apiKey, apiSecret })
    const saveRes = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/merchant/config',
      { 'content-type': 'application/json', authorization: `Bearer ${shopJwt}` },
      JSON.stringify({
        shop: 'e2e-shop.myshopify.com',
        accountType: 'custodial',
        walletType: 'bitcoin',
        blinkApiKey: 'blink_secret_e2e_key',
        blinkWebhookSecret: whsec,
        shopifyAccessToken: 'injected_evil_token'
      })
    )
    assert.equal(saveRes.status, 200)
    assert.equal(store.getShop('e2e-shop.myshopify.com').shopifyAccessToken, 'shpat_e2e_token')

    const getCfg = await (await dispatchToHttpServer(
      appServer,
      'GET',
      '/api/merchant/config?shop=e2e-shop.myshopify.com',
      { cookie: sessionCookie }
    )).json()
    assert.equal(getCfg.hasBlinkApiKey, true)
    assert.ok(!JSON.stringify(getCfg).includes('blink_secret_e2e_key'))

    // 4. Reject spoofed lower order amount on POST /api/checkout/invoice
    const spoofedInvRes = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/checkout/invoice',
      { 'content-type': 'application/json' },
      JSON.stringify({
        shop: 'e2e-shop.myshopify.com',
        orderId: '9001',
        amount: '0.01',
        currency: 'USD'
      })
    )
    assert.equal(spoofedInvRes.status, 400)

    // 5. Create invoice using authoritative Shopify order amount (without trusting client amount)
    const invRes = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/checkout/invoice',
      { 'content-type': 'application/json' },
      JSON.stringify({
        shop: 'e2e-shop.myshopify.com',
        orderId: '9001'
      })
    )
    assert.equal(invRes.status, 200)
    const invJson = await invRes.json()
    assert.equal(invJson.paymentHash, 'e2e_hash_001')
    assert.equal(invJson.satoshis, 52000)

    // 6. Hosted checkout page & authenticated Admin UI render safely
    const pageHtml = await (await dispatchToHttpServer(appServer, 'GET', '/checkout/e2e-shop.myshopify.com/9001')).text()
    assert.ok(pageHtml.includes('lnbc520u1testinvoice'))
    const adminHtml = await (await dispatchToHttpServer(
      appServer,
      'GET',
      '/?shop=e2e-shop.myshopify.com',
      { cookie: sessionCookie }
    )).text()
    assert.ok(adminHtml.includes('Blink Bitcoin &amp; Lightning Settings'))

    // 7. Offsite Payments Session endpoint returns unique Blink checkout redirect URL
    const psRes = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/payments/session',
      { 'content-type': 'application/json', 'shopify-shop-domain': 'e2e-shop.myshopify.com' },
      JSON.stringify({ gid: 'gid://shopify/PaymentSession/ps_1', id: 'ps_1', amount: '50.00', currency: 'USD' })
    )
    assert.equal(psRes.status, 200)
    assert.ok((await psRes.json()).redirect_url.includes('https://pay.blink.sv/checkout/e2e_hash_002'))

    // 8. Reject unauthenticated / forged Blink webhook
    const webhookBody = JSON.stringify({ transaction: { initiationVia: { paymentHash: 'e2e_hash_001' } } })
    const badHookRes = await dispatchToHttpServer(
      appServer,
      'POST',
      '/api/webhooks/blink',
      { 'content-type': 'application/json', 'svix-id': 'm1', 'svix-timestamp': '1', 'svix-signature': 'v1,bad' },
      webhookBody
    )
    assert.equal(badHookRes.status, 401)

    // 9. Valid Svix webhook triggers live Blink status check -> Shopify orderMarkAsPaid
    invoiceStatuses.set('e2e_hash_001', 'PAID')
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

    // 10. Polling confirms PAID
    const statusJson = await (await dispatchToHttpServer(appServer, 'GET', '/api/checkout/status?shop=e2e-shop.myshopify.com&orderId=9001')).json()
    assert.equal(statusJson.status, 'PAID')
    assert.equal(statusJson.shopifyMarkedPaid, true)

    // 11. Shopify app/uninstalled webhook with valid HMAC removes shop credentials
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
    const deletedRes = await dispatchToHttpServer(
      appServer,
      'GET',
      '/api/merchant/config?shop=e2e-shop.myshopify.com',
      { cookie: sessionCookie }
    )
    assert.equal(deletedRes.status, 404)
  })
})
