import fs from 'node:fs'
import path from 'node:path'

/**
 * Persistent JSON-backed store for Shopify store configurations, OAuth states, and order-invoice mappings.
 * Provides per-order in-process async locking to prevent concurrent duplicate settlement or invoice creation.
 */
export class PluginStore {
  constructor ({ filePath = null } = {}) {
    this.filePath = filePath
    this.state = {
      shops: {},
      invoicesByOrderKey: {},
      orderKeyByPaymentHash: {},
      oauthStates: {}
    }
    this.locks = new Map()
    if (this.filePath) {
      this._load()
    }
  }

  _load () {
    if (!fs.existsSync(this.filePath)) return
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        this.state = {
          shops: parsed.shops || {},
          invoicesByOrderKey: parsed.invoicesByOrderKey || {},
          orderKeyByPaymentHash: parsed.orderKeyByPaymentHash || {},
          oauthStates: parsed.oauthStates || {}
        }
      }
    } catch {
      // Fall back to empty state if file was partially written outside atomic rename
    }
  }

  _persist () {
    if (!this.filePath) return
    const dir = path.dirname(this.filePath)
    fs.mkdirSync(dir, { recursive: true })
    const tmpPath = `${this.filePath}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8')
    fs.renameSync(tmpPath, this.filePath)
  }

  /**
   * Serializes asynchronous work keyed by an order or payment lock identifier.
   */
  async withLock (key, fn) {
    const prev = this.locks.get(key) || Promise.resolve()
    let release
    const current = new Promise((resolve) => {
      release = resolve
    })
    this.locks.set(key, prev.then(() => current, () => current))
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.locks.get(key) === current) {
        this.locks.delete(key)
      }
    }
  }

  saveOAuthState (state, shop) {
    this.state.oauthStates[state] = { shop, createdAt: Date.now() }
    this._persist()
  }

  consumeOAuthState (state) {
    const entry = this.state.oauthStates[state]
    if (!entry) return null
    delete this.state.oauthStates[state]
    this._persist()
    return entry
  }

  getShop (shop) {
    return this.state.shops[String(shop || '').toLowerCase()] || null
  }

  upsertShop (shop, patch) {
    const key = String(shop || '').toLowerCase()
    const existing = this.state.shops[key] || {
      shop: key,
      blinkEnv: 'blink',
      accountType: 'custodial',
      walletType: 'bitcoin',
      expiresInMinutes: 15,
      memoPrefix: 'Shopify #',
      installedAt: new Date().toISOString()
    }
    const updated = {
      ...existing,
      ...patch,
      shop: key,
      updatedAt: new Date().toISOString()
    }
    this.state.shops[key] = updated
    this._persist()
    return updated
  }

  deleteShop (shop) {
    const key = String(shop || '').toLowerCase()
    delete this.state.shops[key]
    this._persist()
  }

  makeOrderKey (shop, orderId) {
    return `${String(shop).toLowerCase()}::${String(orderId)}`
  }

  getInvoiceByOrder (shop, orderId) {
    return this.state.invoicesByOrderKey[this.makeOrderKey(shop, orderId)] || null
  }

  getInvoiceByPaymentHash (paymentHash) {
    const orderKey = this.state.orderKeyByPaymentHash[paymentHash]
    if (!orderKey) return null
    return this.state.invoicesByOrderKey[orderKey] || null
  }

  saveInvoice (record) {
    const orderKey = this.makeOrderKey(record.shop, record.orderId)
    const enriched = {
      ...record,
      orderKey,
      updatedAt: new Date().toISOString()
    }
    this.state.invoicesByOrderKey[orderKey] = enriched
    if (record.paymentHash) {
      this.state.orderKeyByPaymentHash[record.paymentHash] = orderKey
    }
    this._persist()
    return enriched
  }

  listShopInvoices (shop, limit = 25) {
    const prefix = `${String(shop || '').toLowerCase()}::`
    return Object.values(this.state.invoicesByOrderKey)
      .filter((inv) => inv.orderKey.startsWith(prefix))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, limit)
  }
}
