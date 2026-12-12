import { resolveBlinkEndpoints } from '../config.js'
import { BlinkGraphQLClient } from '../blink/client.js'
import { LnurlPayClient } from '../blink/lnurl.js'
import { ShopifyAdminClient, normalizeOrderGid } from '../shopify/adminClient.js'

/**
 * Coordinates invoice creation, reuse, settlement verification, and Shopify order updates
 * across both custodial Blink API Key mode (BTC & Stablesats USD) and non-custodial LNURL mode.
 */
export class BlinkShopifyPaymentService {
  constructor ({
    store,
    fetchImpl = globalThis.fetch,
    allowHttpLocalhost = false,
    shopifyApiVersion = '2025-10',
    shopifyBaseUrlOverride = null,
    blinkApiUrlOverride = null,
    blinkPayUrlOverride = null
  }) {
    this.store = store
    this.fetchImpl = fetchImpl
    this.allowHttpLocalhost = allowHttpLocalhost
    this.shopifyApiVersion = shopifyApiVersion
    this.shopifyBaseUrlOverride = shopifyBaseUrlOverride
    this.blinkApiUrlOverride = blinkApiUrlOverride
    this.blinkPayUrlOverride = blinkPayUrlOverride
  }

  _buildBlinkClient (shopConfig) {
    const endpoints = resolveBlinkEndpoints(shopConfig.blinkEnv, {
      apiUrl: this.blinkApiUrlOverride || undefined,
      payUrl: this.blinkPayUrlOverride || undefined
    })
    const client = new BlinkGraphQLClient({
      apiUrl: endpoints.apiUrl,
      apiKey: shopConfig.blinkApiKey || '',
      fetchImpl: this.fetchImpl,
      allowHttpLocalhost: this.allowHttpLocalhost
    })
    return { client, endpoints }
  }

  _buildShopifyClient (shopConfig) {
    return new ShopifyAdminClient({
      shop: shopConfig.shop,
      accessToken: shopConfig.shopifyAccessToken,
      apiVersion: this.shopifyApiVersion,
      baseUrl: this.shopifyBaseUrlOverride || null,
      fetchImpl: this.fetchImpl
    })
  }

  /**
   * Verifies merchant Blink credentials (either API key scopes + wallets, or LNURL-pay address).
   */
  async verifyMerchantBlinkConfig (configInput) {
    const accountType = configInput.accountType === 'non_custodial' ? 'non_custodial' : 'custodial'
    if (accountType === 'non_custodial') {
      const lnurl = new LnurlPayClient({
        fetchImpl: this.fetchImpl,
        allowHttpLocalhost: this.allowHttpLocalhost
      })
      const domainParts = String(configInput.lnAddress || '').trim().toLowerCase().split('@')
      if (domainParts.length !== 2) {
        return { valid: false, reason: 'Invalid Lightning Address format' }
      }
      const proto = this.allowHttpLocalhost ? 'http' : 'https'
      const meta = await lnurl.fetchJson(`${proto}://${domainParts[1]}/.well-known/lnurlp/${encodeURIComponent(domainParts[0])}`)
      return {
        valid: meta.tag === 'payRequest' && Boolean(meta.callback),
        accountType: 'non_custodial',
        minSendable: meta.minSendable,
        maxSendable: meta.maxSendable
      }
    }

    const { client } = this._buildBlinkClient(configInput)
    const result = await client.verifyApiKey()
    return {
      valid: result.valid,
      accountType: 'custodial',
      scopes: result.scopes,
      availableWallets: Object.keys(result.wallets)
    }
  }

  /**
   * Creates or reuses an active Blink Lightning invoice for a Shopify order.
   * When `shopConfig.shopifyAccessToken` is present and the call is not an Offsite Payments App session,
   * always fetches the authoritative order amount, currency, and financial status from Shopify Admin API.
   */
  async createOrGetOrderInvoice ({
    shop,
    orderId,
    orderName = null,
    amount = null,
    currency = null,
    returnUrl = null,
    paymentSessionId = null
  }) {
    const shopConfig = this.store.getShop(shop)
    if (!shopConfig) {
      throw new Error(`Shop not configured: ${shop}`)
    }
    const normalizedOrderId = paymentSessionId ? String(orderId) : normalizeOrderGid(orderId)
    const lockKey = `invoice:${shopConfig.shop}:${normalizedOrderId}`

    return this.store.withLock(lockKey, async () => {
      const existing = this.store.getInvoiceByOrder(shopConfig.shop, normalizedOrderId)
      if (existing) {
        if (existing.status === 'PAID') {
          return existing
        }
        if (existing.accountType === 'custodial' && existing.paymentHash) {
          try {
            const { client } = this._buildBlinkClient(shopConfig)
            const remote = await client.getInvoiceStatus(existing.paymentHash)
            if (remote?.status === 'PAID') {
              return this._finalizePaidInvoice(shopConfig, existing)
            }
            if (remote?.status && remote.status !== 'EXPIRED') {
              return existing
            }
          } catch {
            if (existing.expiresAt && new Date(existing.expiresAt).getTime() > Date.now()) {
              return existing
            }
          }
        } else if (existing.expiresAt && new Date(existing.expiresAt).getTime() > Date.now()) {
          return existing
        }
      }

      let resolvedAmount = amount !== null ? Number(amount) : null
      let resolvedCurrency = currency ? String(currency).toUpperCase() : null
      let resolvedOrderName = orderName

      // Always verify authoritative order amount & currency from Shopify Admin API when installed
      if (shopConfig.shopifyAccessToken && !paymentSessionId) {
        const shopify = this._buildShopifyClient(shopConfig)
        const order = await shopify.getOrder(normalizedOrderId)
        const money = order.totalOutstandingSet?.shopMoney || order.totalPriceSet?.shopMoney
        const authAmount = Number(money?.amount)
        const authCurrency = String(money?.currencyCode || 'USD').toUpperCase()

        // Reject client-supplied underpayment / currency tampering attempts
        if (amount !== null && amount !== undefined && Number.isFinite(Number(amount))) {
          if (Math.abs(Number(amount) - authAmount) > 0.01) {
            const err = new Error('Client-supplied amount does not match authoritative Shopify order total')
            err.statusCode = 400
            throw err
          }
        }
        if (currency && String(currency).toUpperCase() !== authCurrency) {
          const err = new Error('Client-supplied currency does not match authoritative Shopify order currency')
          err.statusCode = 400
          throw err
        }

        resolvedAmount = authAmount
        resolvedCurrency = authCurrency
        resolvedOrderName = resolvedOrderName || order.name

        if (order.displayFinancialStatus === 'PAID') {
          return this.store.saveInvoice({
            shop: shopConfig.shop,
            orderId: normalizedOrderId,
            orderName: resolvedOrderName,
            status: 'PAID',
            shopifyMarkedPaid: true,
            accountType: shopConfig.accountType || 'custodial',
            walletCurrency: shopConfig.walletType === 'stablesats' ? 'USD' : 'BTC',
            fiatAmount: resolvedAmount,
            fiatCurrency: resolvedCurrency,
            createdAt: new Date().toISOString()
          })
        }
      }

      if (!Number.isFinite(resolvedAmount) || resolvedAmount <= 0 || !resolvedCurrency) {
        throw new Error('Order amount and currency are required to generate a Blink invoice')
      }

      const memoLabel = resolvedOrderName || normalizedOrderId.split('/').pop()
      const memo = `${shopConfig.memoPrefix || 'Shopify #'}${memoLabel}`.trim()
      const expiresIn = Number(shopConfig.expiresInMinutes || 15)
      const expiresAt = new Date(Date.now() + expiresIn * 60_000).toISOString()

      if (shopConfig.accountType === 'non_custodial') {
        const { client: rateClient } = this._buildBlinkClient(shopConfig)
        const est = await rateClient.currencyConversionEstimation(resolvedAmount, resolvedCurrency)
        const lnurl = new LnurlPayClient({
          fetchImpl: this.fetchImpl,
          allowHttpLocalhost: this.allowHttpLocalhost
        })
        const lnurlInv = await lnurl.createInvoice({
          lnAddress: shopConfig.lnAddress,
          amountSats: est.btcSatAmount,
          comment: memo
        })
        return this.store.saveInvoice({
          shop: shopConfig.shop,
          orderId: normalizedOrderId,
          orderName: resolvedOrderName,
          paymentSessionId,
          accountType: 'non_custodial',
          walletCurrency: 'BTC',
          lnAddress: shopConfig.lnAddress,
          fiatAmount: resolvedAmount,
          fiatCurrency: resolvedCurrency,
          satoshis: lnurlInv.satoshis,
          usdCents: null,
          paymentHash: lnurlInv.paymentHash,
          paymentRequest: lnurlInv.paymentRequest,
          verifyUrl: lnurlInv.verifyUrl,
          checkoutUrl: null,
          status: 'PENDING',
          shopifyMarkedPaid: false,
          expiresAt,
          createdAt: new Date().toISOString()
        })
      }

      const { client, endpoints } = this._buildBlinkClient(shopConfig)
      const estimation = await client.currencyConversionEstimation(resolvedAmount, resolvedCurrency)
      const wallets = await client.getWallets()
      const useStablesats = shopConfig.walletType === 'stablesats'
      const targetCurrency = useStablesats ? 'USD' : 'BTC'
      const walletId = wallets[targetCurrency]
      if (!walletId) {
        throw new Error(`Blink account does not have a ${targetCurrency} wallet`)
      }

      const invoice = useStablesats
        ? await client.createStablesatsInvoice({
          amountCents: estimation.usdCentAmount,
          expiresIn,
          memo,
          walletId
        })
        : await client.createBtcInvoice({
          amountSats: estimation.btcSatAmount,
          expiresIn,
          memo,
          walletId
        })

      let checkoutUrl = `${endpoints.payUrl}/checkout/${encodeURIComponent(invoice.paymentHash)}`
      if (returnUrl) {
        checkoutUrl += `?returnUrl=${encodeURIComponent(returnUrl)}`
      }

      return this.store.saveInvoice({
        shop: shopConfig.shop,
        orderId: normalizedOrderId,
        orderName: resolvedOrderName,
        paymentSessionId,
        accountType: 'custodial',
        walletCurrency: targetCurrency,
        fiatAmount: resolvedAmount,
        fiatCurrency: resolvedCurrency,
        satoshis: invoice.satoshis ?? estimation.btcSatAmount,
        usdCents: useStablesats ? estimation.usdCentAmount : null,
        paymentHash: invoice.paymentHash,
        paymentRequest: invoice.paymentRequest,
        paymentSecret: invoice.paymentSecret || null,
        checkoutUrl,
        status: invoice.paymentStatus || 'PENDING',
        shopifyMarkedPaid: false,
        expiresAt,
        createdAt: invoice.createdAt || new Date().toISOString()
      })
    })
  }

  /**
   * Handles a Blink webhook event by looking up the order for `paymentHash`,
   * re-querying Blink's GraphQL API for authoritative status, and marking the Shopify order paid.
   */
  async handleBlinkWebhook (payload) {
    const paymentHash = payload?.transaction?.initiationVia?.paymentHash || payload?.paymentHash
    if (!paymentHash) {
      return { handled: false, reason: 'Missing paymentHash in Blink webhook payload' }
    }

    const record = this.store.getInvoiceByPaymentHash(paymentHash)
    if (!record) {
      return { handled: false, reason: `No Shopify order mapped to paymentHash ${paymentHash}` }
    }

    const updated = await this.checkOrderSettlement(record.shop, record.orderId, {
      isPaymentSession: Boolean(record.paymentSessionId)
    })
    return {
      handled: true,
      shop: record.shop,
      orderId: record.orderId,
      status: updated.status,
      shopifyMarkedPaid: updated.shopifyMarkedPaid
    }
  }

  /**
   * Checks live invoice settlement via Blink GraphQL (custodial) or LUD-21 verify (non-custodial),
   * and atomically updates Shopify when paid.
   */
  async checkOrderSettlement (shop, orderId, { isPaymentSession = false } = {}) {
    const shopConfig = this.store.getShop(shop)
    if (!shopConfig) {
      throw new Error(`Shop not configured: ${shop}`)
    }
    const normalizedOrderId = isPaymentSession ? String(orderId) : normalizeOrderGid(orderId)
    const lockKey = `settle:${shopConfig.shop}:${normalizedOrderId}`

    return this.store.withLock(lockKey, async () => {
      const record = this.store.getInvoiceByOrder(shopConfig.shop, normalizedOrderId)
      if (!record) {
        throw new Error(`No invoice found for order ${normalizedOrderId}`)
      }
      if (record.status === 'PAID' && record.shopifyMarkedPaid) {
        return record
      }

      if (record.accountType === 'non_custodial') {
        if (record.verifyUrl) {
          const lnurl = new LnurlPayClient({
            fetchImpl: this.fetchImpl,
            allowHttpLocalhost: this.allowHttpLocalhost
          })
          const verifyRes = await lnurl.verifyInvoice(record.verifyUrl)
          if (verifyRes.settled) {
            return this._finalizePaidInvoice(shopConfig, record)
          }
        }
        return record
      }

      const { client } = this._buildBlinkClient(shopConfig)
      const remote = await client.getInvoiceStatus(record.paymentHash)
      const remoteStatus = remote?.status || record.status
      if (remoteStatus === 'PAID') {
        return this._finalizePaidInvoice(shopConfig, record)
      }
      if (remoteStatus === 'EXPIRED' && record.status !== 'EXPIRED') {
        if (record.paymentSessionId && shopConfig.shopifyAccessToken) {
          const shopify = this._buildShopifyClient(shopConfig)
          await shopify.paymentSessionReject({
            paymentSessionId: record.paymentSessionId,
            reasonCode: 'EXPIRED_PAYMENT_METHOD',
            reasonMessage: 'Blink Lightning invoice expired'
          })
        }
        return this.store.saveInvoice({ ...record, status: 'EXPIRED' })
      }
      return record
    })
  }

  async _finalizePaidInvoice (shopConfig, record) {
    let marked = record.shopifyMarkedPaid
    if (!marked && shopConfig.shopifyAccessToken) {
      const shopify = this._buildShopifyClient(shopConfig)
      if (record.paymentSessionId) {
        await shopify.paymentSessionResolve({ paymentSessionId: record.paymentSessionId })
      } else {
        await shopify.orderMarkAsPaid(record.orderId)
      }
      marked = true
    }

    return this.store.saveInvoice({
      ...record,
      status: 'PAID',
      shopifyMarkedPaid: marked,
      paidAt: record.paidAt || new Date().toISOString()
    })
  }
}
