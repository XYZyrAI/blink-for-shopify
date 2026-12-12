import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { validateOutboundUrl, isPrivateOrReservedIp } from '../../src/security/ssrf.js'
import {
  isValidShopDomain,
  maskSecret,
  signMerchantSessionToken,
  verifyBlinkWebhookSignature,
  verifyMerchantSessionToken,
  verifyShopifyOAuthHmac,
  verifyShopifySessionJwt,
  verifyShopifyWebhookHmac
} from '../../src/security/hmac.js'

describe('SSRF & Outbound URL Policy', () => {
  it('blocks private/loopback/metadata IPs and non-HTTPS URLs by default', () => {
    assert.equal(isPrivateOrReservedIp('127.0.0.1'), true)
    assert.equal(isPrivateOrReservedIp('169.254.169.254'), true)
    assert.equal(isPrivateOrReservedIp('10.10.0.5'), true)
    assert.equal(isPrivateOrReservedIp('192.168.1.10'), true)
    assert.equal(isPrivateOrReservedIp('::1'), true)
    assert.equal(isPrivateOrReservedIp('8.8.8.8'), false)

    assert.equal(validateOutboundUrl('http://api.blink.sv/graphql').allowed, false)
    assert.equal(validateOutboundUrl('https://localhost/graphql').allowed, false)
    assert.equal(validateOutboundUrl('https://169.254.169.254/latest/meta-data').allowed, false)
    assert.equal(validateOutboundUrl('https://user:pass@api.blink.sv/graphql').allowed, false)
    assert.equal(validateOutboundUrl('https://api.blink.sv/graphql').allowed, true)
  })

  it('allows localhost http only when explicitly enabled for test harnesses', () => {
    assert.equal(validateOutboundUrl('http://127.0.0.1:4567/graphql', { allowHttpLocalhost: true }).allowed, true)
    assert.equal(validateOutboundUrl('http://example.com/graphql', { allowHttpLocalhost: true }).allowed, false)
  })
})

describe('Shopify & Blink HMAC / Svix Security', () => {
  const secret = 'shpss_test_secret_123456'

  it('validates canonical *.myshopify.com domains', () => {
    assert.equal(isValidShopDomain('demo-store.myshopify.com'), true)
    assert.equal(isValidShopDomain('evil.com'), false)
    assert.equal(isValidShopDomain('demo.myshopify.com.evil.com'), false)
  })

  it('verifies Shopify OAuth query HMAC and rejects tampering', () => {
    const params = new URLSearchParams({
      code: 'auth_code_1',
      shop: 'demo-store.myshopify.com',
      state: 'nonce123',
      timestamp: '1700000000'
    })
    const entries = [...params.entries()].sort(([a], [b]) => a.localeCompare(b))
    const msg = entries.map(([k, v]) => `${k}=${v}`).join('&')
    const hmac = crypto.createHmac('sha256', secret).update(msg).digest('hex')
    params.set('hmac', hmac)

    assert.equal(verifyShopifyOAuthHmac(params, secret), true)

    params.set('shop', 'attacker.myshopify.com')
    assert.equal(verifyShopifyOAuthHmac(params, secret), false)
  })

  it('verifies Shopify webhook X-Shopify-Hmac-Sha256', () => {
    const body = Buffer.from('{"id":12345}', 'utf8')
    const sig = crypto.createHmac('sha256', secret).update(body).digest('base64')
    assert.equal(verifyShopifyWebhookHmac(body, sig, secret), true)
    assert.equal(verifyShopifyWebhookHmac(body, 'invalid', secret), false)
  })

  it('verifies Svix v1 webhook signature and rejects stale timestamps', () => {
    const rawSecret = crypto.randomBytes(32)
    const whsec = `whsec_${rawSecret.toString('base64')}`
    const body = JSON.stringify({ transaction: { initiationVia: { paymentHash: 'abc' } } })
    const nowSec = 1_765_000_000
    const msgId = 'msg_123'
    const sig = crypto
      .createHmac('sha256', rawSecret)
      .update(`${msgId}.${nowSec}.${body}`)
      .digest('base64')

    const validRes = verifyBlinkWebhookSignature(
      body,
      { 'svix-id': msgId, 'svix-timestamp': String(nowSec), 'svix-signature': `v1,${sig}` },
      whsec,
      { nowMs: nowSec * 1000, toleranceSeconds: 300 }
    )
    assert.equal(validRes.valid, true)
    assert.equal(validRes.mode, 'svix-v1')

    const staleRes = verifyBlinkWebhookSignature(
      body,
      { 'svix-id': msgId, 'svix-timestamp': String(nowSec - 600), 'svix-signature': `v1,${sig}` },
      whsec,
      { nowMs: nowSec * 1000, toleranceSeconds: 300 }
    )
    assert.equal(staleRes.valid, false)
  })

  it('masks secrets cleanly', () => {
    assert.equal(maskSecret('blink_1234567890abcd'), 'blin...abcd')
    assert.equal(maskSecret('short'), '****')
    assert.equal(maskSecret(''), '')
  })

  it('signs and verifies merchant session tokens and Shopify App Bridge HS256 JWTs', () => {
    const nowMs = 1_765_000_000_000
    const token = signMerchantSessionToken({ shop: 'demo-store.myshopify.com', apiSecret: secret, ttlSeconds: 60, nowMs })
    assert.equal(verifyMerchantSessionToken(token, secret, { nowMs }).shop, 'demo-store.myshopify.com')
    assert.equal(verifyMerchantSessionToken(token, secret, { nowMs: nowMs + 120_000 }).valid, false)
    assert.equal(verifyMerchantSessionToken(`${token}tamper`, secret, { nowMs }).valid, false)

    const apiKey = 'shopify_client_123'
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify({
      aud: apiKey,
      dest: 'https://demo-store.myshopify.com',
      exp: Math.floor(nowMs / 1000) + 120,
      nbf: Math.floor(nowMs / 1000) - 10
    })).toString('base64url')
    const sig = crypto.createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')
    const jwt = `${header}.${payload}.${sig}`

    const jwtRes = verifyShopifySessionJwt(jwt, { apiKey, apiSecret: secret, nowMs })
    assert.equal(jwtRes.valid, true)
    assert.equal(jwtRes.shop, 'demo-store.myshopify.com')
    assert.equal(verifyShopifySessionJwt(jwt, { apiKey: 'other_key', apiSecret: secret, nowMs }).valid, false)
  })
})
