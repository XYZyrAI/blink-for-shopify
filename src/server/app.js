import http from 'node:http'
import { URL } from 'node:url'
import {
  isValidShopDomain,
  maskSecret,
  verifyBlinkWebhookSignature,
  verifyShopifyWebhookHmac
} from '../security/hmac.js'
import { buildOAuthInstallUrl, completeOAuthCallback } from '../shopify/oauth.js'
import { renderAdminDashboard, renderCheckoutPage } from './views.js'

const MAX_BODY_BYTES = 1024 * 1024 // 1 MiB

function readRawBody (req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function sendJson (res, statusCode, data) {
  const body = JSON.stringify(data)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

function sendHtml (res, statusCode, html) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(html)
}

function setCorsHeaders (res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
}

/**
 * Creates the Blink for Shopify HTTP server handling OAuth, Admin UI, Checkout Extension API,
 * Offsite Payments App sessions, Blink webhooks, and Shopify webhooks.
 */
export function createAppServer ({
  config,
  store,
  paymentService,
  fetchImpl = globalThis.fetch,
  oauthBaseUrlOverride = null
}) {
  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`)
      const pathname = reqUrl.pathname

      if (pathname.startsWith('/api/checkout')) {
        setCorsHeaders(res)
        if (req.method === 'OPTIONS') {
          res.writeHead(204)
          res.end()
          return
        }
      }

      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true, service: 'blink-for-shopify' })
      }

      // Merchant Admin Dashboard
      if (req.method === 'GET' && pathname === '/') {
        const shop = (reqUrl.searchParams.get('shop') || '').toLowerCase()
        const shopConfig = shop ? store.getShop(shop) : null
        const invoices = shop ? store.listShopInvoices(shop) : []
        return sendHtml(
          res,
          200,
          renderAdminDashboard({
            shop,
            config: shopConfig,
            maskedKey: maskSecret(shopConfig?.blinkApiKey),
            invoices,
            appUrl: config.appUrl
          })
        )
      }

      // Shopify OAuth Install Start
      if (req.method === 'GET' && pathname === '/auth') {
        const shop = (reqUrl.searchParams.get('shop') || '').toLowerCase()
        if (!isValidShopDomain(shop)) {
          return sendJson(res, 400, { error: 'Invalid shop domain' })
        }
        const { installUrl, state } = buildOAuthInstallUrl({
          shop,
          apiKey: config.shopifyApiKey,
          scopes: config.shopifyScopes,
          redirectUri: `${config.appUrl}/auth/callback`
        })
        store.saveOAuthState(state, shop)
        res.writeHead(302, { Location: installUrl })
        res.end()
        return
      }

      // Shopify OAuth Callback
      if (req.method === 'GET' && pathname === '/auth/callback') {
        const state = reqUrl.searchParams.get('state') || ''
        const stateEntry = store.consumeOAuthState(state)
        const tokenRes = await completeOAuthCallback({
          searchParams: reqUrl.searchParams,
          expectedState: stateEntry ? state : null,
          apiKey: config.shopifyApiKey,
          apiSecret: config.shopifyApiSecret,
          oauthBaseUrlOverride,
          fetchImpl
        })
        store.upsertShop(tokenRes.shop, {
          shopifyAccessToken: tokenRes.accessToken,
          shopifyScope: tokenRes.scope
        })
        res.writeHead(302, { Location: `/?shop=${encodeURIComponent(tokenRes.shop)}` })
        res.end()
        return
      }

      // Merchant Config Read (never returns raw API key or Shopify token)
      if (req.method === 'GET' && pathname === '/api/merchant/config') {
        const shop = (reqUrl.searchParams.get('shop') || '').toLowerCase()
        if (!isValidShopDomain(shop)) {
          return sendJson(res, 400, { error: 'Invalid shop domain' })
        }
        const cfg = store.getShop(shop)
        if (!cfg) {
          return sendJson(res, 404, { error: 'Shop not found' })
        }
        return sendJson(res, 200, {
          shop: cfg.shop,
          accountType: cfg.accountType,
          blinkEnv: cfg.blinkEnv,
          walletType: cfg.walletType,
          lnAddress: cfg.lnAddress || '',
          memoPrefix: cfg.memoPrefix,
          expiresInMinutes: cfg.expiresInMinutes,
          hasBlinkApiKey: Boolean(cfg.blinkApiKey),
          maskedBlinkApiKey: maskSecret(cfg.blinkApiKey),
          hasWebhookSecret: Boolean(cfg.blinkWebhookSecret)
        })
      }

      // Merchant Config Update
      if (req.method === 'POST' && pathname === '/api/merchant/config') {
        const raw = await readRawBody(req)
        const body = JSON.parse(raw.toString('utf8') || '{}')
        const shop = String(body.shop || '').toLowerCase()
        if (!isValidShopDomain(shop)) {
          return sendJson(res, 400, { error: 'Invalid shop domain' })
        }
        const existing = store.getShop(shop)
        const patch = {
          accountType: body.accountType === 'non_custodial' ? 'non_custodial' : 'custodial',
          blinkEnv: body.blinkEnv === 'staging' ? 'staging' : 'blink',
          walletType: body.walletType === 'stablesats' ? 'stablesats' : 'bitcoin',
          memoPrefix: typeof body.memoPrefix === 'string' ? body.memoPrefix.slice(0, 40) : (existing?.memoPrefix || 'Shopify #'),
          expiresInMinutes: Math.max(1, Math.min(1440, Number(body.expiresInMinutes || existing?.expiresInMinutes || 15)))
        }
        if (body.blinkApiKey) patch.blinkApiKey = String(body.blinkApiKey).trim()
        if (body.lnAddress !== undefined) patch.lnAddress = String(body.lnAddress).trim().toLowerCase()
        if (body.blinkWebhookSecret) patch.blinkWebhookSecret = String(body.blinkWebhookSecret).trim()
        if (body.blinkApiUrlOverride) patch.blinkApiUrlOverride = String(body.blinkApiUrlOverride).trim()
        if (body.blinkPayUrlOverride) patch.blinkPayUrlOverride = String(body.blinkPayUrlOverride).trim()
        if (body.shopifyAccessToken) patch.shopifyAccessToken = String(body.shopifyAccessToken).trim()

        const saved = store.upsertShop(shop, patch)
        return sendJson(res, 200, {
          shop: saved.shop,
          accountType: saved.accountType,
          blinkEnv: saved.blinkEnv,
          walletType: saved.walletType,
          maskedBlinkApiKey: maskSecret(saved.blinkApiKey)
        })
      }

      // Merchant Blink Credential Verification
      if (req.method === 'POST' && pathname === '/api/merchant/verify') {
        const raw = await readRawBody(req)
        const body = JSON.parse(raw.toString('utf8') || '{}')
        const shopCfg = body.shop ? store.getShop(String(body.shop).toLowerCase()) : null
        const verifyInput = {
          accountType: body.accountType || shopCfg?.accountType || 'custodial',
          blinkEnv: body.blinkEnv || shopCfg?.blinkEnv || 'blink',
          blinkApiKey: body.blinkApiKey || shopCfg?.blinkApiKey || '',
          lnAddress: body.lnAddress || shopCfg?.lnAddress || '',
          blinkApiUrlOverride: body.blinkApiUrlOverride || shopCfg?.blinkApiUrlOverride,
          blinkPayUrlOverride: body.blinkPayUrlOverride || shopCfg?.blinkPayUrlOverride
        }
        const verification = await paymentService.verifyMerchantBlinkConfig(verifyInput)
        return sendJson(res, verification.valid ? 200 : 400, verification)
      }

      // Checkout UI Extension / Storefront: Create or Fetch Invoice for an Order
      if (req.method === 'POST' && pathname === '/api/checkout/invoice') {
        const raw = await readRawBody(req)
        const body = JSON.parse(raw.toString('utf8') || '{}')
        const invoice = await paymentService.createOrGetOrderInvoice({
          shop: body.shop,
          orderId: body.orderId,
          orderName: body.orderName || null,
          amount: body.amount ?? null,
          currency: body.currency ?? null,
          returnUrl: body.returnUrl || null
        })
        return sendJson(res, 200, {
          orderId: invoice.orderId,
          orderName: invoice.orderName,
          paymentHash: invoice.paymentHash,
          paymentRequest: invoice.paymentRequest,
          satoshis: invoice.satoshis,
          usdCents: invoice.usdCents,
          walletCurrency: invoice.walletCurrency,
          checkoutUrl: invoice.checkoutUrl,
          status: invoice.status,
          shopifyMarkedPaid: invoice.shopifyMarkedPaid,
          expiresAt: invoice.expiresAt
        })
      }

      // Checkout UI Extension / Pay Page: Poll Settlement Status
      if (req.method === 'GET' && pathname === '/api/checkout/status') {
        const shop = reqUrl.searchParams.get('shop')
        const orderId = reqUrl.searchParams.get('orderId')
        if (!shop || !orderId) {
          return sendJson(res, 400, { error: 'shop and orderId are required' })
        }
        const record = await paymentService.checkOrderSettlement(shop, orderId)
        return sendJson(res, 200, {
          orderId: record.orderId,
          paymentHash: record.paymentHash,
          status: record.status,
          shopifyMarkedPaid: record.shopifyMarkedPaid,
          paidAt: record.paidAt || null
        })
      }

      // Hosted Pay Page
      if (req.method === 'GET' && pathname.startsWith('/checkout/')) {
        const parts = pathname.split('/').filter(Boolean)
        if (parts.length !== 3) {
          return sendJson(res, 404, { error: 'Invalid checkout path' })
        }
        const shop = decodeURIComponent(parts[1])
        const orderId = decodeURIComponent(parts[2])
        const invoice = await paymentService.createOrGetOrderInvoice({ shop, orderId })
        return sendHtml(res, 200, renderCheckoutPage({ invoice }))
      }

      // Shopify Offsite Payments App Extension Session Endpoint (for approved Payments Partners)
      if (req.method === 'POST' && pathname === '/api/payments/session') {
        const raw = await readRawBody(req)
        const body = JSON.parse(raw.toString('utf8') || '{}')
        const shop = (req.headers['shopify-shop-domain'] || body.shop || '').toString().toLowerCase()
        if (!isValidShopDomain(shop)) {
          return sendJson(res, 400, { error: 'Invalid shop domain' })
        }
        const returnUrl = body.payment_method?.data?.return_url || body.returnUrl || null
        const invoice = await paymentService.createOrGetOrderInvoice({
          shop,
          orderId: body.gid || body.id,
          orderName: body.id,
          amount: body.amount,
          currency: body.currency,
          returnUrl,
          paymentSessionId: body.gid || body.id
        })
        const redirectUrl = invoice.checkoutUrl || `${config.appUrl}/checkout/${encodeURIComponent(shop)}/${encodeURIComponent(invoice.orderId)}`
        return sendJson(res, 200, { redirect_url: redirectUrl })
      }

      // Blink Webhook Receiver (verifies Svix/HMAC signature, then verifies via Blink GraphQL)
      if (req.method === 'POST' && pathname === '/api/webhooks/blink') {
        const raw = await readRawBody(req)
        const payload = JSON.parse(raw.toString('utf8') || '{}')
        const paymentHash = payload?.transaction?.initiationVia?.paymentHash || payload?.paymentHash
        if (!paymentHash) {
          return sendJson(res, 200, { handled: false, reason: 'No paymentHash in payload' })
        }
        const record = store.getInvoiceByPaymentHash(paymentHash)
        if (!record) {
          return sendJson(res, 200, { handled: false, reason: 'Unknown paymentHash' })
        }
        const shopConfig = store.getShop(record.shop)
        const sigCheck = verifyBlinkWebhookSignature(raw, req.headers, shopConfig?.blinkWebhookSecret, {
          toleranceSeconds: config.blinkWebhookToleranceSeconds
        })
        if (!sigCheck.valid) {
          return sendJson(res, 401, { error: sigCheck.reason })
        }
        const result = await paymentService.handleBlinkWebhook(payload)
        return sendJson(res, 200, result)
      }

      // Shopify Webhooks (orders/create, orders/cancelled, app/uninstalled, compliance)
      if (req.method === 'POST' && (pathname === '/api/webhooks/shopify' || pathname === '/api/webhooks/shopify/compliance')) {
        const raw = await readRawBody(req)
        const hmacHeader = req.headers['x-shopify-hmac-sha256']
        if (!verifyShopifyWebhookHmac(raw, hmacHeader, config.shopifyApiSecret)) {
          return sendJson(res, 401, { error: 'Invalid Shopify webhook HMAC' })
        }
        const topic = String(req.headers['x-shopify-topic'] || '')
        const shop = String(req.headers['x-shopify-shop-domain'] || '').toLowerCase()
        const payload = JSON.parse(raw.toString('utf8') || '{}')

        if (topic === 'app/uninstalled' && isValidShopDomain(shop)) {
          store.deleteShop(shop)
          return sendJson(res, 200, { ok: true, topic })
        }

        if (topic === 'orders/create' && isValidShopDomain(shop) && payload.id) {
          const gateways = Array.isArray(payload.payment_gateway_names) ? payload.payment_gateway_names : []
          const isBlinkOrder = gateways.some((g) => /blink|bitcoin|lightning/i.test(String(g)))
          if (isBlinkOrder && store.getShop(shop)) {
            await paymentService.createOrGetOrderInvoice({
              shop,
              orderId: String(payload.id),
              orderName: payload.name || `#${payload.order_number || payload.id}`,
              amount: payload.total_outstanding || payload.total_price,
              currency: payload.currency
            })
          }
        }

        return sendJson(res, 200, { ok: true, topic })
      }

      return sendJson(res, 404, { error: 'Not found' })
    } catch (err) {
      return sendJson(res, 500, { error: err?.message || 'Internal server error' })
    }
  })

  return server
}
