import { isValidShopDomain } from '../security/hmac.js'

/**
 * Normalizes a numeric or GID Shopify order identifier into `gid://shopify/Order/<id>`.
 */
export function normalizeOrderGid (orderId) {
  const str = String(orderId || '').trim()
  if (!str) throw new Error('Order ID is required')
  if (str.startsWith('gid://shopify/Order/')) return str
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid Shopify Order ID: ${str}`)
  }
  return `gid://shopify/Order/${str}`
}

/**
 * Client for Shopify Admin GraphQL API and Shopify Payments Apps API.
 */
export class ShopifyAdminClient {
  constructor ({ shop, accessToken, apiVersion = '2025-10', baseUrl = null, fetchImpl = globalThis.fetch }) {
    if (!isValidShopDomain(shop)) {
      throw new Error(`Invalid Shopify shop domain: ${shop}`)
    }
    if (!accessToken) {
      throw new Error('Shopify accessToken is required')
    }
    this.shop = shop.toLowerCase()
    this.accessToken = accessToken
    this.apiVersion = apiVersion
    this.baseUrl = baseUrl || `https://${this.shop}`
    this.fetchImpl = fetchImpl
  }

  async graphql (query, variables = {}, endpointPath = `/admin/api/${this.apiVersion}/graphql.json`) {
    const url = `${this.baseUrl.replace(/\/+$/, '')}${endpointPath}`
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': this.accessToken
      },
      body: JSON.stringify({ query, variables })
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`Shopify GraphQL HTTP ${res.status}: ${text.slice(0, 200)}`)
    }
    const payload = await res.json()
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      throw new Error(`Shopify GraphQL error: ${payload.errors.map((e) => e.message).join('; ')}`)
    }
    return payload.data
  }

  /**
   * Fetches order total, currency, name, and current financial status from Shopify Admin API.
   */
  async getOrder (orderId) {
    const gid = normalizeOrderGid(orderId)
    const query = `query GetOrder($id: ID!) {
      order(id: $id) {
        id
        name
        displayFinancialStatus
        totalOutstandingSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
      }
    }`
    const data = await this.graphql(query, { id: gid })
    if (!data?.order) {
      throw new Error(`Shopify order not found: ${gid}`)
    }
    return data.order
  }

  /**
   * Marks a pending Shopify order as PAID via `orderMarkAsPaid`.
   */
  async orderMarkAsPaid (orderId) {
    const gid = normalizeOrderGid(orderId)
    const mutation = `mutation OrderMarkAsPaid($input: OrderMarkAsPaidInput!) {
      orderMarkAsPaid(input: $input) {
        order {
          id
          name
          displayFinancialStatus
        }
        userErrors {
          field
          message
        }
      }
    }`
    const data = await this.graphql(mutation, { input: { id: gid } })
    const result = data?.orderMarkAsPaid
    if (result?.userErrors?.length) {
      const msg = result.userErrors.map((e) => e.message).join('; ')
      throw new Error(`Shopify orderMarkAsPaid error: ${msg}`)
    }
    return result?.order
  }

  /**
   * Resolves a Shopify Offsite Payments App session (`paymentSessionResolve`).
   */
  async paymentSessionResolve ({ paymentSessionId }) {
    const mutation = `mutation PaymentSessionResolve($id: ID!) {
      paymentSessionResolve(id: $id) {
        paymentSession {
          id
          state {
            ... on PaymentSessionStateResolved {
              code
            }
          }
        }
        userErrors {
          field
          message
        }
      }
    }`
    const data = await this.graphql(
      mutation,
      { id: paymentSessionId },
      `/payments_apps/api/${this.apiVersion}/graphql.json`
    )
    const res = data?.paymentSessionResolve
    if (res?.userErrors?.length) {
      throw new Error(`paymentSessionResolve error: ${res.userErrors.map((e) => e.message).join('; ')}`)
    }
    return res?.paymentSession
  }

  /**
   * Rejects a Shopify Offsite Payments App session (`paymentSessionReject`) on expiry/failure.
   */
  async paymentSessionReject ({ paymentSessionId, reasonCode = 'PROCESSING_ERROR', reasonMessage = 'Invoice expired' }) {
    const mutation = `mutation PaymentSessionReject($id: ID!, $reason: PaymentSessionRejectionReasonInput!) {
      paymentSessionReject(id: $id, reason: $reason) {
        paymentSession {
          id
        }
        userErrors {
          field
          message
        }
      }
    }`
    const data = await this.graphql(
      mutation,
      { id: paymentSessionId, reason: { code: reasonCode, merchantMessage: reasonMessage } },
      `/payments_apps/api/${this.apiVersion}/graphql.json`
    )
    const res = data?.paymentSessionReject
    if (res?.userErrors?.length) {
      throw new Error(`paymentSessionReject error: ${res.userErrors.map((e) => e.message).join('; ')}`)
    }
    return res?.paymentSession
  }
}
