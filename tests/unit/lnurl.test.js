import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { decodeBolt11Basic, LnurlPayClient, parseLightningAddress } from '../../src/blink/lnurl.js'

// Build a syntactically valid minimal Bech32 BOLT11 string for deterministic unit tests
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
function buildTestBolt11 ({ hrp = 'lnbc10u', paymentHashHex = '11'.repeat(32) } = {}) {
  const bytes = Buffer.from(paymentHashHex, 'hex')
  const pWords = []
  let acc = 0
  let bits = 0
  for (const b of bytes) {
    acc = (acc << 8) | b
    bits += 8
    while (bits >= 5) {
      bits -= 5
      pWords.push((acc >> bits) & 31)
    }
  }
  if (bits > 0) pWords.push((acc << (5 - bits)) & 31)
  while (pWords.length < 52) pWords.push(0)

  // 7 timestamp words + tag(1) + len(52 -> [1, 20]) + 52 words + dummy sig + 6 checksum words
  const words = [
    0, 0, 0, 0, 0, 0, 0,
    1, 1, 20,
    ...pWords,
    0, 0, 0, 0, 0, 0
  ]
  return `${hrp}1${words.map((w) => CHARSET[w]).join('')}`
}

describe('LNURL-pay & BOLT11 Decoder', () => {
  it('parses valid Lightning addresses and rejects invalid ones', () => {
    const parsed = parseLightningAddress('Shop@Blink.sv')
    assert.equal(parsed.address, 'shop@blink.sv')
    assert.equal(parsed.metadataUrl, 'https://blink.sv/.well-known/lnurlp/shop')
    assert.equal(parseLightningAddress('not-an-address'), null)
  })

  it('decodes BOLT11 amount and 32-byte paymentHash', () => {
    const expectedHash = 'ab'.repeat(32)
    const pr = buildTestBolt11({ hrp: 'lnbc250u', paymentHashHex: expectedHash })
    const decoded = decodeBolt11Basic(pr)
    assert.equal(decoded.network, 'lnbc')
    assert.equal(decoded.amountSats, 25000)
    assert.equal(decoded.amountMsat, 25_000_000)
    assert.equal(decoded.paymentHash, expectedHash)
  })

  it('fetches LNURL metadata, validates invoice amount, and checks LUD-21 verify', async () => {
    const expectedHash = 'cd'.repeat(32)
    const validPr = buildTestBolt11({ hrp: 'lnbc10u', paymentHashHex: expectedHash })
    const wrongPr = buildTestBolt11({ hrp: 'lnbc50u', paymentHashHex: expectedHash })

    const fakeFetch = async (url) => {
      if (url.includes('/.well-known/lnurlp/')) {
        return {
          ok: true,
          status: 200,
          async json () {
            return {
              tag: 'payRequest',
              callback: 'https://blink.sv/lnurl/cb',
              minSendable: 1000,
              maxSendable: 100_000_000,
              commentAllowed: 80
            }
          }
        }
      }
      if (url.includes('/lnurl/cb')) {
        const u = new URL(url)
        const returnWrong = u.searchParams.get('comment') === 'wrong'
        return {
          ok: true,
          status: 200,
          async json () {
            return {
              pr: returnWrong ? wrongPr : validPr,
              verify: 'https://blink.sv/lnurl/verify/123'
            }
          }
        }
      }
      return {
        ok: true,
        status: 200,
        async json () { return { settled: true, preimage: 'ff'.repeat(32) } }
      }
    }

    const client = new LnurlPayClient({ fetchImpl: fakeFetch })
    const inv = await client.createInvoice({ lnAddress: 'merchant@blink.sv', amountSats: 1000, comment: 'Order #42' })
    assert.equal(inv.paymentHash, expectedHash)
    assert.equal(inv.satoshis, 1000)

    await assert.rejects(
      () => client.createInvoice({ lnAddress: 'merchant@blink.sv', amountSats: 1000, comment: 'wrong' }),
      /amount mismatch/
    )

    const verified = await client.verifyInvoice(inv.verifyUrl)
    assert.equal(verified.settled, true)
  })
})
