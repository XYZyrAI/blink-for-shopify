import { validateOutboundUrl } from '../security/ssrf.js'

const LN_ADDRESS_RE = /^[a-zA-Z0-9._-]+@([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}$/
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'

/**
 * Parses a Lightning Address (e.g. `merchant@blink.sv`) into `{ username, domain, metadataUrl }`.
 */
export function parseLightningAddress (address, { protocol = 'https' } = {}) {
  if (typeof address !== 'string') return null
  const trimmed = address.trim().toLowerCase()
  if (!LN_ADDRESS_RE.test(trimmed)) return null
  const [username, domain] = trimmed.split('@')
  return {
    address: trimmed,
    username,
    domain,
    metadataUrl: `${protocol}://${domain}/.well-known/lnurlp/${encodeURIComponent(username)}`
  }
}

/**
 * Decodes minimal BOLT11 Bech32 fields (human-readable prefix amount in millisats & 256-bit payment_hash tag `p`).
 * Returns null if the string is not a syntactically valid BOLT11 invoice.
 */
export function decodeBolt11Basic (invoice) {
  if (typeof invoice !== 'string') return null
  const clean = invoice.trim().toLowerCase()
  const sepIdx = clean.lastIndexOf('1')
  if (sepIdx < 3 || sepIdx + 7 > clean.length) return null

  const hrp = clean.slice(0, sepIdx)
  if (!hrp.startsWith('lnbc') && !hrp.startsWith('lntb') && !hrp.startsWith('lnbcrt')) {
    return null
  }

  const dataStr = clean.slice(sepIdx + 1, clean.length - 6)
  const words = []
  for (const ch of dataStr) {
    const idx = BECH32_CHARSET.indexOf(ch)
    if (idx === -1) return null
    words.push(idx)
  }

  // Parse amount from HRP after network prefix
  const networkPrefix = hrp.startsWith('lnbcrt') ? 'lnbcrt' : hrp.slice(0, 4)
  const amountPart = hrp.slice(networkPrefix.length)
  let amountMsat = null
  if (amountPart.length > 0) {
    const match = amountPart.match(/^(\d+)([munp]?)$/)
    if (!match) return null
    const value = BigInt(match[1])
    const mult = match[2]
    // 1 BTC = 100,000,000,000 msat
    const multipliers = {
      '': 100_000_000_000n,
      m: 100_000_000n,
      u: 100_000n,
      n: 100n,
      p: 1n // p is 0.1 msat; handled by /10n
    }
    amountMsat = mult === 'p' ? (value / 10n) : (value * multipliers[mult])
  }

  // Timestamp is first 7 5-bit words (35 bits), then tagged fields
  let cursor = 7
  let paymentHash = null
  while (cursor + 3 <= words.length) {
    const tag = words[cursor]
    const dataLength = (words[cursor + 1] << 5) | words[cursor + 2]
    cursor += 3
    if (cursor + dataLength > words.length) break
    const fieldWords = words.slice(cursor, cursor + dataLength)
    cursor += dataLength
    // Tag 1 ('p') is 52 5-bit words = 260 bits -> 32 bytes payment hash
    if (tag === 1 && dataLength === 52) {
      paymentHash = words5BitToHex(fieldWords, 32)
      break
    }
  }

  return {
    network: networkPrefix,
    amountMsat: amountMsat !== null ? Number(amountMsat) : null,
    amountSats: amountMsat !== null ? Math.floor(Number(amountMsat) / 1000) : null,
    paymentHash
  }
}

function words5BitToHex (words, byteCount) {
  let acc = 0
  let bits = 0
  const bytes = []
  for (const w of words) {
    acc = (acc << 5) | w
    bits += 5
    while (bits >= 8 && bytes.length < byteCount) {
      bits -= 8
      bytes.push((acc >> bits) & 0xff)
    }
  }
  return Buffer.from(bytes).toString('hex')
}

/**
 * Non-custodial LNURL-pay + LUD-21 verify client for Lightning Addresses (e.g. `merchant@blink.sv`).
 */
export class LnurlPayClient {
  constructor ({ fetchImpl = globalThis.fetch, allowHttpLocalhost = false, timeoutMs = 10_000 } = {}) {
    this.fetchImpl = fetchImpl
    this.allowHttpLocalhost = allowHttpLocalhost
    this.timeoutMs = timeoutMs
  }

  async fetchJson (url) {
    const check = validateOutboundUrl(url, { allowHttpLocalhost: this.allowHttpLocalhost })
    if (!check.allowed) {
      throw new Error(`Unsafe LNURL URL rejected: ${check.reason}`)
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal
      })
      if (!res.ok) {
        throw new Error(`LNURL HTTP ${res.status}`)
      }
      const data = await res.json()
      if (data?.status === 'ERROR') {
        throw new Error(data.reason || 'LNURL error response')
      }
      return data
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Resolves a Lightning Address and requests a BOLT11 invoice for `amountSats`.
   * Validates that the returned BOLT11 invoice matches the requested millisatoshi amount.
   */
  async createInvoice ({ lnAddress, amountSats, comment = '' }) {
    const parsed = parseLightningAddress(lnAddress, {
      protocol: this.allowHttpLocalhost ? 'http' : 'https'
    })
    if (!parsed) {
      throw new Error('Invalid Lightning Address format')
    }
    // In production mode, disallow localhost/private domains even if metadataUrl was constructed
    const metaCheck = validateOutboundUrl(parsed.metadataUrl, { allowHttpLocalhost: this.allowHttpLocalhost })
    if (!metaCheck.allowed) {
      throw new Error(`Unsafe Lightning Address domain: ${metaCheck.reason}`)
    }

    const metadata = await this.fetchJson(parsed.metadataUrl)
    if (metadata.tag !== 'payRequest' || !metadata.callback) {
      throw new Error('Invalid LNURL-pay metadata: missing payRequest callback')
    }

    const amountMsat = Math.round(Number(amountSats)) * 1000
    if (amountMsat < Number(metadata.minSendable || 0) || amountMsat > Number(metadata.maxSendable || Infinity)) {
      throw new Error(`Requested amount ${amountMsat} msat outside LNURL bounds`)
    }

    const cbUrl = new URL(metadata.callback)
    cbUrl.searchParams.set('amount', String(amountMsat))
    if (comment && metadata.commentAllowed && Number(metadata.commentAllowed) > 0) {
      cbUrl.searchParams.set('comment', comment.slice(0, Number(metadata.commentAllowed)))
    }

    const invResp = await this.fetchJson(cbUrl.toString())
    if (!invResp.pr) {
      throw new Error('LNURL callback did not return a BOLT11 invoice (pr)')
    }

    const decoded = decodeBolt11Basic(invResp.pr)
    if (!decoded || (decoded.amountMsat !== null && decoded.amountMsat !== amountMsat)) {
      throw new Error('LNURL invoice validation failed: amount mismatch or invalid BOLT11')
    }

    return {
      paymentRequest: invResp.pr,
      paymentHash: decoded.paymentHash,
      satoshis: Math.round(Number(amountSats)),
      verifyUrl: invResp.verify || null,
      lnAddress: parsed.address
    }
  }

  /**
   * Checks LUD-21 verify URL for invoice settlement (`{ settled: true, preimage: ... }`).
   */
  async verifyInvoice (verifyUrl) {
    if (!verifyUrl) {
      return { settled: false }
    }
    const data = await this.fetchJson(verifyUrl)
    return {
      settled: Boolean(data?.settled),
      preimage: data?.preimage || null
    }
  }
}
