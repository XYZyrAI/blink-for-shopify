# Architecture Overview

## End-to-End Payment Lifecycle

1. **Order Creation / Checkout:**
   - Buyer selects **Bitcoin & Lightning (Blink)** at Shopify checkout.
   - Either Shopify's `orders/create` webhook or the Thank You page extension (`extensions/blink-checkout-ui/src/Checkout.jsx`) calls `POST /api/checkout/invoice`.
2. **Invoice Creation (`BlinkShopifyPaymentService.createOrGetOrderInvoice`):**
   - Acquires an in-process per-order lock (`invoice:<shop>::<orderId>`) and checks if a non-expired invoice already exists.
   - Queries Blink `currencyConversionEstimation(amount, currency)` for live exchange rate conversion.
   - **BTC Wallet:** resolves `BTC` wallet ID via `me.defaultAccount.wallets` and creates an invoice via `lnInvoiceCreate`.
   - **Stablesats USD Wallet:** resolves `USD` wallet ID and creates a USD-denominated invoice via `lnUsdInvoiceCreate` (`usdCentAmount`).
   - **Non-Custodial LNURL:** resolves `merchant@blink.sv/.well-known/lnurlp/merchant`, requests a BOLT11 invoice, verifies the decoded amount, and stores the LUD-21 `verify` URL.
3. **Settlement Verification & Shopify Update:**
   - **Push path:** Blink sends a webhook to `POST /api/webhooks/blink` with `transaction.initiationVia.paymentHash`. Signature is verified (Svix v1 / HMAC-SHA256), then the backend queries Blink GraphQL `lnInvoicePaymentStatusByHash` directly.
   - **Pull path:** Checkout UI extension and hosted pay page poll `GET /api/checkout/status?shop=...&orderId=...`.
   - When status is `PAID`, `_finalizePaidInvoice` atomically calls Shopify Admin GraphQL `orderMarkAsPaid` (or `paymentSessionResolve` for Payments App sessions) and records `shopifyMarkedPaid: true`.
