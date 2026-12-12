# Blink for Shopify

Accept Bitcoin and Lightning payments on **Shopify** directly into your [Blink](https://www.blink.sv/) account (BTC or Stablesats USD) using the Blink GraphQL API or a non-custodial Lightning Address.

Built for Galoy/Blink Bounty [`GaloyMoney/blink#3683`](https://github.com/GaloyMoney/blink/discussions/3683).

---

## Features

- **Custodial Blink GraphQL API Mode (`X-API-KEY`)**
  - Verifies API key permissions (`RECEIVE` / `WRITE`) and discovers merchant `BTC` and `USD` (Stablesats) wallets automatically.
  - Real-time fiat-to-satoshi / USD-cent conversion via Blink's `currencyConversionEstimation` query.
  - Supports receiving in **Bitcoin (`BTC`)** via `lnInvoiceCreate` or **Stablesats (`USD`)** via `lnUsdInvoiceCreate`.
  - Hosted Blink checkout redirect (`https://pay.blink.sv/checkout/<paymentHash>`) and inline BOLT11 invoice.
- **Non-Custodial Lightning Address Mode (`merchant@blink.sv`)**
  - Connects via LNURL-pay (`/.well-known/lnurlp/<user>`) + LUD-21 `verify` polling without storing a Blink API key.
  - Validates returned BOLT11 invoice amount and payment hash before displaying to buyers.
- **Two Shopify Integration Paths (Overcoming Payments Partner Gating)**
  1. **Immediate Universal Path (All Shopify Plans):** Shopify Manual Payment Method (*"Bitcoin / Lightning via Blink"*) + **Checkout UI Extension** (`extensions/blink-checkout-ui`) on Thank You & Order Status pages + automated Shopify Admin GraphQL `orderMarkAsPaid`. Works immediately without invite-only Shopify Payments Partner approval.
  2. **Offsite Payments App Extension Path (Payments Partners):** Ready-to-deploy `extensions/blink-payments-offsite` + `POST /api/payments/session` calling `paymentSessionResolve` / `paymentSessionReject`.
- **Security & Reliability**
  - Shopify OAuth HMAC-SHA256 & Shopify Webhook `X-Shopify-Hmac-Sha256` verification using constant-time comparison.
  - Blink Svix (`svix-id`, `svix-timestamp`, `svix-signature`) & `X-Blink-Signature` webhook verification with replay tolerance.
  - Authoritative settlement check: webhooks trigger a live GraphQL `lnInvoicePaymentStatusByHash` verification before marking any Shopify order paid.
  - Per-order async locks + idempotent `shopifyMarkedPaid` guard prevent duplicate invoices or double-marking orders.
  - Strict outbound URL SSRF guard (HTTPS-only, blocks private/loopback/metadata IP ranges and embedded credentials).

---

## Quick Start

### Prerequisites
- Node.js `>= 20.0.0` (zero external runtime npm dependencies required for backend & test suite)
- A [Blink](https://dashboard.blink.sv/) account + API Key (with `RECEIVE` scope) or Lightning Address
- A Shopify Partner account & Development Store

### Run Tests
```bash
node --test tests/unit/*.test.js tests/integration/*.test.js
```

### Start Backend Server
```bash
cp .env.example .env
# Fill in SHOPIFY_API_KEY, SHOPIFY_API_SECRET, and APP_URL
node src/index.js
```

Open `http://127.0.0.1:3000/?shop=your-store.myshopify.com` to configure Blink credentials, choose **Bitcoin (BTC)** or **Stablesats (USD)**, and test your Blink API connection.

---

## Documentation

- [Shopify Merchant & Developer Setup Guide](docs/SHOPIFY_SETUP.md)
- [Architecture & Blink GraphQL Flow](docs/ARCHITECTURE.md)
- [Shopify App Store Submission Checklist](docs/APP_STORE_SUBMISSION.md)
- [Security Policy](SECURITY.md)
