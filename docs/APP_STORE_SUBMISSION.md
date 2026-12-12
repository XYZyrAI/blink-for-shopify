# Shopify App Store Submission Checklist

1. **App Listing & Visual Assets**
   - App name: `Blink Bitcoin & Lightning`
   - Provide 1200x1200 app icon, 1600x900 feature image, and checkout screenshots showing BTC & Stablesats USD configuration and Thank You page payment flow.
2. **Mandatory Compliance Webhooks (`shopify.app.toml`)**
   - `customers/data_request`, `customers/redact`, and `shop/redact` are routed to `/api/webhooks/shopify/compliance` with mandatory `X-Shopify-Hmac-Sha256` verification.
3. **Access Scopes Justification**
   - `read_orders`: fetch authoritative order amount, currency, and financial status.
   - `write_orders`: execute `orderMarkAsPaid` when Blink confirms Lightning settlement.
   - `read_payment_customizations`: detect active payment methods.
4. **Reviewer Test Credentials**
   - Provide a staging Blink API key (`api.staging.galoy.io`) or test Lightning Address, plus a Shopify development store with the **Blink Lightning Checkout** UI extension enabled on the Thank You page.
5. **Automated Test Verification**
   - Run `node --test tests/unit/*.test.js tests/integration/*.test.js` prior to release tagging.
