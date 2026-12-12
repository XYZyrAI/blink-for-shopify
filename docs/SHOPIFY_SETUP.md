# Shopify Setup & Deployment Guide

## 1. Create the App in Shopify Partner Dashboard

1. Log in to the [Shopify Partner Dashboard](https://partners.shopify.com/) and create a new app.
2. Copy your **Client ID** (`SHOPIFY_API_KEY`) and **Client Secret** (`SHOPIFY_API_SECRET`) into `.env` and `shopify.app.toml`.
3. Set **App URL** to your HTTPS deployment origin (`https://your-domain.example.com`) and **Allowed redirection URL** to `https://your-domain.example.com/auth/callback`.

## 2. Deploy Backend & Checkout UI Extension

1. Deploy this Node.js backend (`node src/index.js`) behind HTTPS (Fly.io, Render, Railway, or Docker).
2. Install the app on your development store by visiting:
   ```
   https://your-domain.example.com/auth?shop=your-store.myshopify.com
   ```
3. In the embedded **Blink Bitcoin & Lightning Settings** dashboard:
   - Choose **Custodial (Blink API Key)** or **Non-Custodial (Lightning Address)**.
   - Select **Production (`api.blink.sv`)** or **Staging (`api.staging.galoy.io`)**.
   - Select **Bitcoin (BTC Sats Wallet)** or **Stablesats (USD Wallet)**.
   - Paste your Blink API Key (with `RECEIVE` scope) from [dashboard.blink.sv](https://dashboard.blink.sv/).
   - Click **Test Blink Connection**, then **Save Configuration**.
4. Copy the displayed **Blink Dashboard Webhook URL** (`https://your-domain.example.com/api/webhooks/blink`) into your Blink Dashboard webhook settings (and optionally save the Svix `whsec_...` secret).

## 3. Enable Bitcoin & Lightning at Shopify Checkout (No Payments Partner Required)

1. In Shopify Admin, go to **Settings → Payments → Manual payment methods → Add manual payment method**.
2. Choose **Create custom payment method**:
   - **Custom payment method name:** `Bitcoin & Lightning (Blink)`
   - **Additional details:** `Pay instantly on the next screen via Lightning invoice or Blink Checkout.`
3. Deploy the Checkout UI extension (`shopify app deploy` from this repo) and open **Settings → Checkout → Customize**:
   - Add the **Blink Lightning Checkout** block to both the **Thank you** and **Order status** pages.
   - Set **Blink App Backend URL** in the block settings to `https://your-domain.example.com`.
4. When a buyer checks out with `Bitcoin & Lightning (Blink)`, Shopify creates the order with `PENDING` status, displays the live Blink invoice & `Open Blink Checkout` button, and as soon as Blink confirms settlement (via webhook or extension polling), the backend calls Shopify Admin GraphQL `orderMarkAsPaid` automatically.

## 4. Optional: Offsite Payments App Extension (For Approved Shopify Payments Partners)

Once Blink / the app owner holds Shopify Payments Partner approval:
1. Update `extensions/blink-payments-offsite/shopify.extension.toml` with your production domain.
2. Deploy with `shopify app deploy`.
3. Shopify routes checkout sessions to `POST /api/payments/session`, redirects buyers to `https://pay.blink.sv/checkout/<paymentHash>?returnUrl=...`, and receives `paymentSessionResolve` upon settlement.
