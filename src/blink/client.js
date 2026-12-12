import { validateOutboundUrl } from '../security/ssrf.js'

const DEFAULT_TIMEOUT_MS = 15_000

/**
 * GraphQL client for Blink's API (`https://api.blink.sv/graphql` or staging/self-hosted Galoy).
 * Supports both BTC (`lnInvoiceCreate`) and Stablesats USD (`lnUsdInvoiceCreate`) wallets.
 */
export class BlinkGraphQLClient {
  constructor ({ apiUrl, apiKey, fetchImpl = globalThis.fetch, allowHttpLocalhost = false, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    const check = validateOutboundUrl(apiUrl, { allowHttpLocalhost })
    if (!check.allowed) {
      throw new Error(`Unsafe Blink API URL: ${check.reason}`)
    }
    this.apiUrl = apiUrl
    this.apiKey = apiKey || ''
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
  }

  /**
   * Executes a GraphQL request against the Blink endpoint with an abort timeout.
   */
  async request (query, variables = undefined, { requireAuth = true } = {}) {
    if (requireAuth && !this.apiKey) {
      throw new Error('Blink API key is required for this operation')
    }

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json'
    }
    if (this.apiKey) {
      headers['X-API-KEY'] = this.apiKey
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let res
    try {
      res = await this.fetchImpl(this.apiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(variables !== undefined ? { query, variables } : { query }),
        signal: controller.signal
      })
    } finally {
      clearTimeout(timer)
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`Blink API HTTP ${res.status}: ${text.slice(0, 200)}`)
    }

    const payload = await res.json()
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      const msg = payload.errors.map((e) => e.message || 'Unknown GraphQL error').join('; ')
      throw new Error(`Blink GraphQL error: ${msg}`)
    }
    return payload.data
  }

  /**
   * Returns authorization scopes for the configured API key (e.g. ['READ', 'RECEIVE']).
   */
  async getAuthorizationScopes () {
    const query = `query Authorization {
      authorization {
        scopes
      }
    }`
    const data = await this.request(query)
    return data?.authorization?.scopes || []
  }

  /**
   * Verifies that the API key is valid and has RECEIVE or WRITE permission.
   */
  async verifyApiKey () {
    const scopes = await this.getAuthorizationScopes()
    const hasReceive = scopes.includes('RECEIVE') || scopes.includes('WRITE')
    const wallets = hasReceive ? await this.getWallets() : {}
    return {
      valid: hasReceive,
      scopes,
      wallets
    }
  }

  /**
   * Returns a currency-keyed map of wallet IDs, e.g. { BTC: '...', USD: '...' }.
   */
  async getWallets () {
    const query = `query Wallets {
      me {
        defaultAccount {
          wallets {
            id
            walletCurrency
          }
        }
      }
    }`
    const data = await this.request(query)
    const list = data?.me?.defaultAccount?.wallets || []
    const wallets = {}
    for (const w of list) {
      if (w?.walletCurrency && w?.id) {
        wallets[w.walletCurrency] = w.id
      }
    }
    return wallets
  }

  /**
   * Converts a fiat amount and ISO currency code into Blink satoshis and USD cents.
   */
  async currencyConversionEstimation (amount, currency) {
    const numericAmount = Number(amount)
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      throw new Error('Invoice amount must be a positive number')
    }
    const query = `query CurrencyConversionEstimation($amount: Float!, $currency: DisplayCurrency!) {
      currencyConversionEstimation(amount: $amount, currency: $currency) {
        id
        timestamp
        usdCentAmount
        btcSatAmount
      }
    }`
    const data = await this.request(
      query,
      { amount: numericAmount, currency: String(currency || 'USD').toUpperCase() },
      { requireAuth: false }
    )
    const estimation = data?.currencyConversionEstimation
    if (!estimation) {
      throw new Error('Blink currencyConversionEstimation returned empty result')
    }
    return estimation
  }

  /**
   * Creates a BTC-denominated Lightning invoice via `lnInvoiceCreate`.
   */
  async createBtcInvoice ({ amountSats, expiresIn = 15, memo = '', walletId }) {
    const sats = Math.round(Number(amountSats))
    if (!Number.isFinite(sats) || sats <= 0) {
      throw new Error('amountSats must be a positive integer')
    }
    const query = `mutation lnInvoiceCreate($input: LnInvoiceCreateInput!) {
      lnInvoiceCreate(input: $input) {
        errors {
          message
        }
        invoice {
          createdAt
          paymentHash
          paymentRequest
          paymentSecret
          paymentStatus
          satoshis
        }
      }
    }`
    const data = await this.request(query, {
      input: { amount: sats, expiresIn, memo, walletId }
    })
    const result = data?.lnInvoiceCreate
    if (result?.errors?.length) {
      throw new Error(result.errors.map((e) => e.message).join('; '))
    }
    if (!result?.invoice?.paymentHash) {
      throw new Error('Blink lnInvoiceCreate did not return an invoice')
    }
    return result.invoice
  }

  /**
   * Creates a Stablesats USD-denominated Lightning invoice via `lnUsdInvoiceCreate`.
   * Amount is specified in integer USD cents (minimum 1 cent).
   */
  async createStablesatsInvoice ({ amountCents, expiresIn = 15, memo = '', walletId }) {
    const cents = Math.round(Number(amountCents))
    if (!Number.isFinite(cents) || cents <= 0) {
      throw new Error('amountCents must be a positive integer')
    }
    const query = `mutation LnUsdInvoiceCreate($input: LnUsdInvoiceCreateInput!) {
      lnUsdInvoiceCreate(input: $input) {
        errors {
          code
          message
          path
        }
        invoice {
          createdAt
          externalId
          paymentHash
          paymentRequest
          paymentSecret
          paymentStatus
          satoshis
        }
      }
    }`
    const data = await this.request(query, {
      input: { amount: cents, expiresIn, memo, walletId }
    })
    const result = data?.lnUsdInvoiceCreate
    if (result?.errors?.length) {
      throw new Error(result.errors.map((e) => e.message).join('; '))
    }
    if (!result?.invoice?.paymentHash) {
      throw new Error('Blink lnUsdInvoiceCreate did not return an invoice')
    }
    return result.invoice
  }

  /**
   * Queries invoice settlement status by payment hash.
   */
  async getInvoiceStatus (paymentHash) {
    if (!paymentHash) {
      throw new Error('paymentHash is required')
    }
    const query = `query lnInvoicePaymentStatusByHash($input: LnInvoicePaymentStatusByHashInput!) {
      lnInvoicePaymentStatusByHash(input: $input) {
        paymentHash
        paymentRequest
        status
      }
    }`
    const data = await this.request(query, {
      input: { paymentHash }
    })
    return data?.lnInvoicePaymentStatusByHash || null
  }
}
