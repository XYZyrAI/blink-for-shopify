import { useEffect, useState } from 'react'
import {
  Banner,
  BlockStack,
  Button,
  Heading,
  InlineStack,
  Link,
  Text,
  TextField,
  reactExtension,
  useApi,
  useOrder,
  useSettings,
  useShop
} from '@shopify/ui-extensions-react/checkout'

export default reactExtension('purchase.thank-you.block.render', () => <BlinkPaymentBlock />)

/**
 * Renders the Blink Bitcoin/Lightning invoice on Shopify Thank You & Order Status pages
 * and polls the Blink backend until the order is marked PAID.
 */
function BlinkPaymentBlock () {
  const shop = useShop()
  const order = useOrder()
  const settings = useSettings()
  const api = useApi()

  const backendUrl = String(settings.backend_url || '').replace(/\/+$/, '')
  const orderId = order?.id
  const [invoice, setInvoice] = useState(null)
  const [status, setStatus] = useState('LOADING')
  const [error, setError] = useState(null)

  useEffect(() => {
    if (!backendUrl || !shop?.myshopifyDomain || !orderId) return
    let active = true

    async function loadInvoice () {
      try {
        const res = await fetch(`${backendUrl}/api/checkout/invoice`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            shop: shop.myshopifyDomain,
            orderId,
            orderName: order?.name || null,
            amount: api?.cost?.totalAmount?.current?.amount,
            currency: api?.cost?.totalAmount?.current?.currencyCode
          })
        })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || 'Failed to generate Blink invoice')
        if (active) {
          setInvoice(data)
          setStatus(data.status || 'PENDING')
        }
      } catch (err) {
        if (active) setError(err.message)
      }
    }

    loadInvoice()
    return () => { active = false }
  }, [backendUrl, shop?.myshopifyDomain, orderId])

  useEffect(() => {
    if (!backendUrl || !shop?.myshopifyDomain || !orderId) return
    if (status === 'PAID' || status === 'EXPIRED') return

    const timer = setInterval(async () => {
      try {
        const url = `${backendUrl}/api/checkout/status?shop=${encodeURIComponent(shop.myshopifyDomain)}&orderId=${encodeURIComponent(orderId)}`
        const res = await fetch(url)
        const data = await res.json()
        if (res.ok && data.status) {
          setStatus(data.status)
        }
      } catch {
        // Keep polling transiently
      }
    }, 3500)

    return () => clearInterval(timer)
  }, [backendUrl, shop?.myshopifyDomain, orderId, status])

  if (!backendUrl) {
    return (
      <Banner status="warning" title="Blink Lightning configuration incomplete">
        Set the Blink App Backend URL in checkout extension settings.
      </Banner>
    )
  }

  if (error) {
    return <Banner status="critical" title="Blink Lightning Error">{error}</Banner>
  }

  if (status === 'PAID') {
    return (
      <Banner status="success" title="Bitcoin Lightning payment received">
        Your payment has settled via Blink and your order is marked paid.
      </Banner>
    )
  }

  if (!invoice) {
    return <Text>Generating Blink Lightning invoice...</Text>
  }

  return (
    <BlockStack border="base" padding="base" spacing="base">
      <Heading level={2}>Pay with Bitcoin (Blink Lightning)</Heading>
      <Text>
        Amount: {invoice.satoshis} sats ({invoice.walletCurrency} wallet)
      </Text>
      <TextField
        label="Lightning Invoice (BOLT11)"
        value={invoice.paymentRequest || ''}
        readonly
      />
      <InlineStack spacing="base">
        <Button to={`lightning:${invoice.paymentRequest}`}>Open Lightning Wallet</Button>
        {invoice.checkoutUrl ? (
          <Link to={invoice.checkoutUrl} external>Open Blink Checkout</Link>
        ) : null}
      </InlineStack>
      <Text appearance="subdued">Waiting for Lightning payment confirmation...</Text>
    </BlockStack>
  )
}
