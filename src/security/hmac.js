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
 * Signs an HttpOnly merchant session token bound to a specific Shopify shop domain.
 */
export function signMerchantSessionToken ({ shop, apiSecret, ttlSeconds = 3600, nowMs = Date.now() }) {
  if (!apiSecret || !isValidShopDomain(shop)) {
    throw new Error('apiSecret and valid shop are required to sign session token')
  }
  const payload = {
    shop: shop.toLowerCase(),
    exp: Math.floor(nowMs / 1000) + ttlSeconds
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = crypto.createHmac('sha256', apiSecret).update(encoded).digest('base64url')
  return `${encoded}.${sig}`
}

/**
 * Verifies a signed merchant session cookie token and returns `{ valid, shop }`.
 */
export function verifyMerchantSessionToken (token, apiSecret, { nowMs = Date.now() } = {}) {
  if (!token || !apiSecret || typeof token !== 'string') {
    return { valid: false, reason: 'Missing session token' }
  }
  const parts = token.split('.')
  if (parts.length !== 2) {
    return { valid: false, reason: 'Malformed session token' }
  }
  const [encoded, sig] = parts
  const expectedSig = crypto.createHmac('sha256', apiSecret).update(encoded).digest('base64url')
  if (!safeEqual(expectedSig, sig)) {
    return { valid: false, reason: 'Invalid session token signature' }
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    const nowSec = Math.floor(nowMs / 1000)
    if (!payload.exp || nowSec > payload.exp) {
      return { valid: false, reason: 'Session token expired' }
    }
    if (!isValidShopDomain(payload.shop)) {
      return { valid: false, reason: 'Invalid shop in session token' }
    }
    return { valid: true, shop: payload.shop.toLowerCase() }
  } catch {
    return { valid: false, reason: 'Corrupt session token payload' }
  }
}

/**
 * Verifies a Shopify App Bridge HS256 session JWT (`Authorization: Bearer <token>`).
 * Checks HS256 signature with `apiSecret`, `aud === apiKey`, `exp`/`nbf`, and `dest` shop domain.
 */
export function verifyShopifySessionJwt (jwtToken, { apiKey, apiSecret, nowMs = Date.now() }) {
  if (!jwtToken || !apiSecret || !apiKey || typeof jwtToken !== 'string') {
    return { valid: false, reason: 'Missing JWT or credentials' }
  }
  const parts = jwtToken.split('.')
  if (parts.length !== 3) {
    return { valid: false, reason: 'Malformed JWT' }
  }
  const [headerB64, payloadB64, sigB64] = parts
  const expectedSig = crypto
    .createHmac('sha256', apiSecret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url')
  if (!safeEqual(expectedSig, sigB64)) {
    return { valid: false, reason: 'Invalid JWT signature' }
  }

  try {
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'))
    if (header.alg !== 'HS256') {
      return { valid: false, reason: 'Unsupported JWT algorithm' }
    }
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
    const nowSec = Math.floor(nowMs / 1000)
    if (payload.aud !== apiKey) {
      return { valid: false, reason: 'JWT audience mismatch' }
    }
    if (!payload.exp || nowSec >= payload.exp) {
      return { valid: false, reason: 'JWT expired' }
    }
    if (payload.nbf && nowSec < payload.nbf) {
      return { valid: false, reason: 'JWT not yet valid' }
    }
    const destUrl = new URL(payload.dest)
    const shop = destUrl.hostname.toLowerCase()
    if (!isValidShopDomain(shop)) {
      return { valid: false, reason: 'Invalid dest shop domain in JWT' }
    }
    return { valid: true, shop }
  } catch {
    return { valid: false, reason: 'Invalid JWT payload' }
  }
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
