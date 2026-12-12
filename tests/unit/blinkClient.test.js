import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { BlinkGraphQLClient } from '../../src/blink/client.js'

function mockFetch (handler) {
  return async (url, init) => {
    const body = JSON.parse(init.body)
    const result = await handler(url, init.headers, body)
    return {
      ok: result.status ? result.status < 400 : true,
      status: result.status || 200,
      async json () { return result.json },
      async text () { return JSON.stringify(result.json || {}) }
    }
  }
}

describe('BlinkGraphQLClient', () => {
  it('verifies API key scopes and resolves BTC + USD wallets', async () => {
    const client = new BlinkGraphQLClient({
      apiUrl: 'https://api.blink.sv/graphql',
      apiKey: 'blink_test_key',
      fetchImpl: mockFetch((_url, headers, body) => {
        assert.equal(headers['X-API-KEY'], 'blink_test_key')
        if (body.query.includes('authorization')) {
          return { json: { data: { authorization: { scopes: ['READ', 'RECEIVE'] } } } }
        }
        return {
          json: {
            data: {
              me: {
                defaultAccount: {
                  wallets: [
                    { id: 'btc-wallet-1', walletCurrency: 'BTC' },
                    { id: 'usd-wallet-1', walletCurrency: 'USD' }
                  ]
                }
              }
            }
          }
        }
      })
    })

    const res = await client.verifyApiKey()
    assert.equal(res.valid, true)
    assert.deepEqual(res.wallets, { BTC: 'btc-wallet-1', USD: 'usd-wallet-1' })
  })

  it('creates BTC and Stablesats USD invoices and queries status', async () => {
    const client = new BlinkGraphQLClient({
      apiUrl: 'https://api.blink.sv/graphql',
      apiKey: 'blink_test_key',
      fetchImpl: mockFetch((_url, _headers, body) => {
        if (body.query.includes('currencyConversionEstimation')) {
          return { json: { data: { currencyConversionEstimation: { id: 'est-1', timestamp: 1700000000, usdCentAmount: 2500, btcSatAmount: 26000 } } } }
        }
        if (body.query.includes('lnInvoiceCreate')) {
          assert.equal(body.variables.input.amount, 26000)
          return {
            json: {
              data: {
                lnInvoiceCreate: {
                  errors: [],
                  invoice: { paymentHash: 'hash_btc', paymentRequest: 'lnbc260u1...', paymentStatus: 'PENDING', satoshis: 26000 }
                }
              }
            }
          }
        }
        if (body.query.includes('lnUsdInvoiceCreate')) {
          assert.equal(body.variables.input.amount, 2500)
          return {
            json: {
              data: {
                lnUsdInvoiceCreate: {
                  errors: [],
                  invoice: { paymentHash: 'hash_usd', paymentRequest: 'lnbc260u1...', paymentStatus: 'PENDING', satoshis: 26000 }
                }
              }
            }
          }
        }
        return {
          json: {
            data: {
              lnInvoicePaymentStatusByHash: { paymentHash: 'hash_usd', paymentRequest: 'lnbc260u1...', status: 'PAID' }
            }
          }
        }
      })
    })

    const est = await client.currencyConversionEstimation(25, 'USD')
    assert.equal(est.usdCentAmount, 2500)
    assert.equal(est.btcSatAmount, 26000)

    const btcInv = await client.createBtcInvoice({ amountSats: 26000, walletId: 'btc-wallet-1', memo: 'Order #1001' })
    assert.equal(btcInv.paymentHash, 'hash_btc')

    const usdInv = await client.createStablesatsInvoice({ amountCents: 2500, walletId: 'usd-wallet-1', memo: 'Order #1002' })
    assert.equal(usdInv.paymentHash, 'hash_usd')

    const status = await client.getInvoiceStatus('hash_usd')
    assert.equal(status.status, 'PAID')
  })

  it('throws on GraphQL errors', async () => {
    const client = new BlinkGraphQLClient({
      apiUrl: 'https://api.blink.sv/graphql',
      apiKey: 'bad_key',
      fetchImpl: mockFetch(() => ({ json: { errors: [{ message: 'Invalid API key' }] } }))
    })
    await assert.rejects(() => client.getAuthorizationScopes(), /Invalid API key/)
  })
})
