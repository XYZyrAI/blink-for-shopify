export function escapeHtml (str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Renders the embedded Shopify Merchant Admin setup dashboard for configuring Blink.
 */
export function renderAdminDashboard ({ shop, config, maskedKey, invoices, appUrl }) {
  const safeShop = escapeHtml(shop || 'demo-store.myshopify.com')
  const webhookUrl = escapeHtml(`${appUrl}/api/webhooks/blink`)
  const accountType = config?.accountType || 'custodial'
  const walletType = config?.walletType || 'bitcoin'
  const blinkEnv = config?.blinkEnv || 'blink'
  const lnAddress = escapeHtml(config?.lnAddress || '')
  const memoPrefix = escapeHtml(config?.memoPrefix || 'Shopify #')
  const expiresIn = escapeHtml(String(config?.expiresInMinutes || 15))
  const hasKey = Boolean(maskedKey)

  const rowsHtml = invoices.length
    ? invoices.map((inv) => `
      <tr>
        <td><code>${escapeHtml(inv.orderName || inv.orderId)}</code></td>
        <td>${escapeHtml(inv.walletCurrency || 'BTC')}</td>
        <td>${escapeHtml(String(inv.satoshis ?? '-'))} sats</td>
        <td>${escapeHtml(String(inv.fiatAmount ?? '-'))} ${escapeHtml(inv.fiatCurrency || '')}</td>
        <td><span class="badge badge-${escapeHtml(String(inv.status || 'PENDING').toLowerCase())}">${escapeHtml(inv.status)}</span></td>
        <td>${inv.shopifyMarkedPaid ? 'Yes' : 'No'}</td>
      </tr>`).join('')
    : '<tr><td colspan="6" class="muted">No invoices generated yet.</td></tr>'

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Blink Bitcoin &amp; Lightning for Shopify</title>
  <style>
    :root { --bg: #0f172a; --card: #1e293b; --text: #f8fafc; --muted: #94a3b8; --accent: #f97316; --border: #334155; --ok: #22c55e; --warn: #eab308; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); margin: 0; padding: 24px; }
    .container { max-width: 920px; margin: 0 auto; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 24px; margin-bottom: 20px; }
    h1 { margin: 0 0 8px; font-size: 1.5rem; }
    h2 { margin: 0 0 16px; font-size: 1.15rem; }
    p.muted, .muted { color: var(--muted); font-size: 0.92rem; }
    label { display: block; font-weight: 600; margin: 14px 0 6px; font-size: 0.9rem; }
    input, select { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border); background: #0f172a; color: var(--text); font-size: 0.95rem; }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    .actions { display: flex; gap: 12px; margin-top: 20px; }
    button { background: var(--accent); color: #fff; border: 0; border-radius: 8px; padding: 10px 18px; font-weight: 600; cursor: pointer; font-size: 0.95rem; }
    button.secondary { background: #334155; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); }
    .badge { padding: 3px 8px; border-radius: 999px; font-size: 0.78rem; font-weight: 700; }
    .badge-paid { background: rgba(34,197,94,0.2); color: var(--ok); }
    .badge-pending { background: rgba(234,179,8,0.2); color: var(--warn); }
    .badge-expired { background: rgba(148,163,184,0.2); color: var(--muted); }
    code { background: #0f172a; padding: 2px 6px; border-radius: 4px; font-size: 0.85rem; }
    #statusBanner { margin-top: 12px; font-size: 0.92rem; }
  </style>
</head>
<body>
  <div class="container">
    <div class="card">
      <h1>Blink Bitcoin &amp; Lightning Settings</h1>
      <p class="muted">Store: <code>${safeShop}</code> &middot; Accept instant Bitcoin &amp; Lightning payments directly into your Blink BTC or Stablesats USD account.</p>

      <form id="blinkConfigForm">
        <input type="hidden" name="shop" value="${safeShop}" />
        <div class="row">
          <div>
            <label for="accountType">Integration Mode</label>
            <select id="accountType" name="accountType">
              <option value="custodial" ${accountType === 'custodial' ? 'selected' : ''}>Custodial (Blink API Key — BTC &amp; Stablesats USD)</option>
              <option value="non_custodial" ${accountType === 'non_custodial' ? 'selected' : ''}>Non-Custodial (Lightning Address / LNURL)</option>
            </select>
          </div>
          <div>
            <label for="blinkEnv">Blink Environment</label>
            <select id="blinkEnv" name="blinkEnv">
              <option value="blink" ${blinkEnv === 'blink' ? 'selected' : ''}>Production (api.blink.sv)</option>
              <option value="staging" ${blinkEnv === 'staging' ? 'selected' : ''}>Staging (api.staging.galoy.io)</option>
            </select>
          </div>
        </div>

        <div class="row">
          <div>
            <label for="walletType">Settlement Currency (Custodial)</label>
            <select id="walletType" name="walletType">
              <option value="bitcoin" ${walletType === 'bitcoin' ? 'selected' : ''}>Bitcoin (BTC Sats Wallet)</option>
              <option value="stablesats" ${walletType === 'stablesats' ? 'selected' : ''}>Stablesats (USD Wallet)</option>
            </select>
          </div>
          <div>
            <label for="expiresInMinutes">Invoice Expiry (minutes)</label>
            <input id="expiresInMinutes" name="expiresInMinutes" type="number" min="1" max="1440" value="${expiresIn}" />
          </div>
        </div>

        <label for="blinkApiKey">Blink API Key ${hasKey ? `(saved: ${escapeHtml(maskedKey)})` : ''}</label>
        <input id="blinkApiKey" name="blinkApiKey" type="password" placeholder="${hasKey ? 'Leave blank to keep existing API key' : 'blink_...'}" />

        <label for="lnAddress">Lightning Address (Non-Custodial Mode Only)</label>
        <input id="lnAddress" name="lnAddress" type="text" value="${lnAddress}" placeholder="merchant@blink.sv" />

        <div class="row">
          <div>
            <label for="memoPrefix">Invoice Memo Prefix</label>
            <input id="memoPrefix" name="memoPrefix" type="text" value="${memoPrefix}" />
          </div>
          <div>
            <label for="blinkWebhookSecret">Blink Webhook Secret (Optional Svix / HMAC)</label>
            <input id="blinkWebhookSecret" name="blinkWebhookSecret" type="password" placeholder="whsec_..." />
          </div>
        </div>

        <p class="muted">Blink Dashboard Webhook URL: <code>${webhookUrl}</code></p>

        <div class="actions">
          <button type="button" class="secondary" id="verifyBtn">Test Blink Connection</button>
          <button type="submit">Save Configuration</button>
        </div>
        <div id="statusBanner"></div>
      </form>
    </div>

    <div class="card">
      <h2>Recent Blink Invoices</h2>
      <table>
        <thead>
          <tr><th>Order</th><th>Wallet</th><th>Sats</th><th>Order Total</th><th>Status</th><th>Shopify Paid</th></tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  </div>

  <script>
    const form = document.getElementById('blinkConfigForm');
    const banner = document.getElementById('statusBanner');
    function collectPayload() {
      const fd = new FormData(form);
      const data = Object.fromEntries(fd.entries());
      data.expiresInMinutes = Number(data.expiresInMinutes || 15);
      return data;
    }
    document.getElementById('verifyBtn').addEventListener('click', async () => {
      banner.textContent = 'Verifying Blink credentials...';
      const res = await fetch('/api/merchant/verify', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(collectPayload())
      });
      const json = await res.json();
      banner.textContent = json.valid ? 'Connection verified! Scopes/wallets ready.' : ('Verification failed: ' + (json.error || json.reason || 'Invalid credentials'));
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      banner.textContent = 'Saving configuration...';
      const res = await fetch('/api/merchant/config', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(collectPayload())
      });
      const json = await res.json();
      banner.textContent = res.ok ? 'Saved configuration for ' + json.shop : ('Error: ' + (json.error || 'Failed to save'));
    });
  </script>
</body>
</html>`
}

/**
 * Renders the customer-facing hosted Lightning checkout page (also embeddable from Shopify Order Status).
 */
export function renderCheckoutPage ({ invoice }) {
  const safeShop = escapeHtml(invoice.shop)
  const safeOrderId = escapeHtml(invoice.orderId)
  const safeOrderName = escapeHtml(invoice.orderName || invoice.orderId)
  const safePr = escapeHtml(invoice.paymentRequest || '')
  const safeCheckoutUrl = escapeHtml(invoice.checkoutUrl || '')
  const safeStatus = escapeHtml(invoice.status || 'PENDING')
  const safeSats = escapeHtml(String(invoice.satoshis ?? ''))
  const safeFiat = escapeHtml(`${invoice.fiatAmount ?? ''} ${invoice.fiatCurrency ?? ''}`.trim())

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Pay ${safeOrderName} with Blink</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 24px; display: flex; justify-content: center; }
    .panel { max-width: 520px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 24px; }
    .amount { font-size: 1.6rem; font-weight: 700; margin: 8px 0; color: #fb923c; }
    textarea { width: 100%; box-sizing: border-box; min-height: 92px; background: #0f172a; color: #e2e8f0; border: 1px solid #334155; border-radius: 8px; padding: 10px; font-family: monospace; font-size: 0.8rem; }
    .btn { display: inline-block; background: #f97316; color: #fff; text-decoration: none; border: 0; border-radius: 8px; padding: 10px 16px; font-weight: 600; cursor: pointer; margin-top: 10px; margin-right: 8px; }
    .btn.secondary { background: #334155; }
    .status { margin-top: 14px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="panel">
    <h2>Pay Order ${safeOrderName} with Bitcoin (Lightning)</h2>
    <div class="amount">${safeSats} sats <span style="font-size:0.95rem;color:#94a3b8;">(${safeFiat})</span></div>
    <p>Wallet Mode: <strong>${escapeHtml(invoice.walletCurrency || 'BTC')}</strong></p>
    <textarea readonly id="bolt11">${safePr}</textarea>
    <div>
      <a class="btn" href="lightning:${safePr}">Open Lightning Wallet</a>
      ${safeCheckoutUrl ? `<a class="btn secondary" href="${safeCheckoutUrl}" target="_blank" rel="noopener">Pay on Blink</a>` : ''}
      <button type="button" class="btn secondary" id="copyBtn">Copy Invoice</button>
    </div>
    <div class="status" id="paymentStatus">Status: ${safeStatus}</div>
  </div>
  <script>
    document.getElementById('copyBtn').addEventListener('click', () => {
      navigator.clipboard?.writeText(document.getElementById('bolt11').value);
    });
    const statusEl = document.getElementById('paymentStatus');
    if (${JSON.stringify(invoice.status)} !== 'PAID') {
      const poll = setInterval(async () => {
        try {
          const res = await fetch('/api/checkout/status?shop=' + encodeURIComponent(${JSON.stringify(safeShop)}) + '&orderId=' + encodeURIComponent(${JSON.stringify(safeOrderId)}));
          const data = await res.json();
          statusEl.textContent = 'Status: ' + data.status + (data.shopifyMarkedPaid ? ' (Order marked PAID)' : '');
          if (data.status === 'PAID' || data.status === 'EXPIRED') clearInterval(poll);
        } catch {}
      }, 3000);
    }
  </script>
</body>
</html>`
}
