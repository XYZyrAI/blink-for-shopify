import crypto from 'node:crypto'
import { isValidShopDomain, verifyShopifyOAuthHmac } from '../security/hmac.js'

/**
 * Builds the Shopify OAuth authorization redirect URL and CSRF state nonce.
 */
export function buildOAuthInstallUrl ({ shop, apiKey, scopes, redirectUri }) {
  if (!isValidShopDomain(shop)) {
    throw new Error('Invalid Shopify shop domain')
  }
  const state = crypto.randomBytes(16).toString('hex')
  const url = new URL(`https://${shop.toLowerCase()}/admin/oauth/authorize`)
  url.searchParams.set('client_id', apiKey)
  url.searchParams.set('scope', scopes)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('state', state)
  return { installUrl: url.toString(), state }
}

/**
 * Validates OAuth callback query parameters and exchanges the authorization code for an offline access token.
 */
export async function completeOAuthCallback ({
  searchParams,
  expectedState,
  apiKey,
  apiSecret,
  oauthBaseUrlOverride = null,
  fetchImpl = globalThis.fetch
}) {
  const params = searchParams instanceof URLSearchParams ? searchParams : new URLSearchParams(searchParams)
  const shop = (params.get('shop') || '').toLowerCase()
  const code = params.get('code')
  const state = params.get('state')

  if (!isValidShopDomain(shop)) {
    throw new Error('Invalid shop domain in OAuth callback')
  }
  if (!code) {
    throw new Error('Missing OAuth authorization code')
  }
  if (!expectedState || state !== expectedState) {
    throw new Error('OAuth state mismatch')
  }
  if (!verifyShopifyOAuthHmac(params, apiSecret)) {
    throw new Error('Invalid Shopify OAuth HMAC signature')
  }

  const base = oauthBaseUrlOverride || `https://${shop}`
  const res = await fetchImpl(`${base.replace(/\/+$/, '')}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: apiKey,
      client_secret: apiSecret,
      code
    })
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Shopify token exchange failed (${res.status}): ${body.slice(0, 200)}`)
  }
  const tokenData = await res.json()
  if (!tokenData?.access_token) {
    throw new Error('Shopify token exchange did not return access_token')
  }
  return {
    shop,
    accessToken: tokenData.access_token,
    scope: tokenData.scope || ''
  }
}
