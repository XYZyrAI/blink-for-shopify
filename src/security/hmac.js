import crypto from 'node:crypto'

const SHOPIFY_DOMAIN_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/

/**
 * Validates that a shop identifier is a canonical *.myshopify.com hostname.
 */
export function isValidShopDomain (shop) {
  if (typeof shop !== 'string') return false
  const trimmed = shop.trim().toLowerCase()
  return SHOPIFY_DOMAIN_RE.test(trimmed) && trimmed.length <= 255
}

/**
 * Constant-time comparison of two UTF-8 or hex/base64 strings.
 */
export function safeEqual (a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

/**
 * Verifies Shopify OAuth query parameters using HMAC-SHA256.
 * Per Shopify docs, `hmac` and `signature` are excluded, remaining keys are sorted lexicographically.
 */
export function verifyShopifyOAuthHmac (searchParams, apiSecret) {
  if (!apiSecret) return false
  const params = searchParams instanceof URLSearchParams ? searchParams : new URLSearchParams(searchParams)
  const providedHmac = params.get('hmac')
  if (!providedHmac) return false

  const entries = []
  for (const [key, value] of params.entries()) {
    if (key === 'hmac' || key === 'signature') continue
    entries.push([key, value])
  }
  entries.sort(([a], [b]) => a.localeCompare(b))
  const message = entries.map(([k, v]) => `${k}=${v}`).join('&')
  const digest = crypto.createHmac('sha256', apiSecret).update(message).digest('hex')
  return safeEqual(digest, providedHmac.toLowerCase())
}

/**
 * Verifies Shopify Webhook `X-Shopify-Hmac-Sha256` base64 digest over the raw request body.
 */
export function verifyShopifyWebhookHmac (rawBody, hmacHeader, apiSecret) {
  if (!apiSecret || !hmacHeader) return false
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8')
  const expected = crypto.createHmac('sha256', apiSecret).update(bodyBuf).digest('base64')
  return safeEqual(expected, String(hmacHeader).trim())
}

/**
 * Verifies Svix webhook signatures used by Blink (`svix-id`, `svix-timestamp`, `svix-signature`).
 * Also supports `X-Blink-Signature` (HMAC-SHA256 hex) when configured with a custom HMAC secret.
 */
export function verifyBlinkWebhookSignature (rawBody, headers, secret, options = {}) {
  if (!secret) return { valid: true, mode: 'unauthenticated-poll-verified' }

  const normalizedHeaders = {}
  for (const [k, v] of Object.entries(headers || {})) {
    normalizedHeaders[k.toLowerCase()] = Array.isArray(v) ? v[0] : v
  }

  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '')

  // Option 1: Svix signature headers (Blink dashboard webhooks use Svix)
  const svixId = normalizedHeaders['svix-id']
  const svixTs = normalizedHeaders['svix-timestamp']
  const svixSig = normalizedHeaders['svix-signature']
  if (svixId && svixTs && svixSig) {
    const tsNum = Number.parseInt(svixTs, 10)
    const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000)
    const tolerance = options.toleranceSeconds ?? 300
    if (Number.isNaN(tsNum) || Math.abs(nowSec - tsNum) > tolerance) {
      return { valid: false, reason: 'Webhook timestamp outside tolerance window' }
    }

    const secretRaw = secret.startsWith('whsec_') ? secret.slice(6) : secret
    const secretKey = Buffer.from(secretRaw, 'base64')
    const signedContent = `${svixId}.${svixTs}.${bodyStr}`
    const expectedSig = crypto.createHmac('sha256', secretKey).update(signedContent).digest('base64')

    const candidates = String(svixSig).split(/\s+/).filter(Boolean)
    for (const candidate of candidates) {
      const [version, sigValue] = candidate.split(',', 2)
      if (version === 'v1' && sigValue && safeEqual(expectedSig, sigValue)) {
        return { valid: true, mode: 'svix-v1' }
      }
    }
    return { valid: false, reason: 'Svix signature mismatch' }
  }

  // Option 2: Direct HMAC-SHA256 hex header
  const directSig = normalizedHeaders['x-blink-signature']
  if (directSig) {
    const expectedHex = crypto.createHmac('sha256', secret).update(bodyStr).digest('hex')
    if (safeEqual(expectedHex, String(directSig).toLowerCase())) {
      return { valid: true, mode: 'hmac-sha256' }
    }
    return { valid: false, reason: 'X-Blink-Signature mismatch' }
  }

  return { valid: false, reason: 'Missing webhook signature headers' }
}

/**
 * Masks sensitive credentials (e.g. Blink API keys) before returning config objects to UI clients.
 */
export function maskSecret (secret) {
  if (!secret || typeof secret !== 'string') return ''
  if (secret.length <= 8) return '****'
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`
}
