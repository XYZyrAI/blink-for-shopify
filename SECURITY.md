# Security Policy

## Threat Model & Controls

1. **Webhook Authenticity:**
   - Shopify webhooks (`orders/create`, `orders/cancelled`, `app/uninstalled`, compliance topics) verify `X-Shopify-Hmac-Sha256` against the raw request body using `crypto.timingSafeEqual`.
   - Blink webhooks verify Svix (`svix-id`, `svix-timestamp`, `svix-signature`) or `X-Blink-Signature` signatures when `blinkWebhookSecret` is configured, enforcing a configurable replay window (`BLINK_WEBHOOK_TOLERANCE_SECONDS`, default 300s).
   - Even after webhook receipt, the backend **never trusts webhook payload status blindly**: it queries Blink's GraphQL API (`lnInvoicePaymentStatusByHash`) or LUD-21 `verify` URL before invoking `orderMarkAsPaid`.

2. **SSRF Protection (`src/security/ssrf.js`):**
   - Outbound Blink GraphQL and LNURL requests require `https://`, forbid credentials in URLs, and block `localhost`, `.local`, `.internal`, loopback, link-local (`169.254.0.0/16`), and RFC1918/reserved IPv4 & IPv6 literals.

3. **Credential Hygiene:**
   - Merchant Blink API keys and Shopify Admin access tokens are never returned by `GET /api/merchant/config` or rendered unmasked in Admin HTML views.

4. **BOLT11 Validation:**
   - Non-custodial LNURL invoices are decoded and verified to ensure the BOLT11 amount matches the requested millisatoshi invoice amount.
