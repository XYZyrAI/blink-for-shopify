import path from 'node:path'

export const BLINK_ENVIRONMENTS = Object.freeze({
  blink: {
    apiUrl: 'https://api.blink.sv/graphql',
    payUrl: 'https://pay.blink.sv'
  },
  staging: {
    apiUrl: 'https://api.staging.galoy.io/graphql',
    payUrl: 'https://pay.staging.galoy.io'
  }
})

/**
 * Resolves the Blink GraphQL endpoint and hosted pay URL for an environment.
 * Custom Galoy instances are supported when explicit URLs are provided and pass policy checks.
 */
export function resolveBlinkEndpoints (env = 'blink', overrides = {}) {
  const preset = BLINK_ENVIRONMENTS[env] || BLINK_ENVIRONMENTS.blink
  return {
    env: BLINK_ENVIRONMENTS[env] ? env : 'blink',
    apiUrl: overrides.apiUrl || preset.apiUrl,
    payUrl: overrides.payUrl || preset.payUrl
  }
}

/**
 * Loads runtime application configuration from environment variables and defaults.
 */
export function loadRuntimeConfig (envVars = process.env) {
  return {
    port: Number.parseInt(envVars.PORT || '3000', 10),
    host: envVars.HOST || '127.0.0.1',
    appUrl: (envVars.APP_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    dataDir: path.resolve(envVars.DATA_DIR || './data'),
    shopifyApiKey: envVars.SHOPIFY_API_KEY || '',
    shopifyApiSecret: envVars.SHOPIFY_API_SECRET || '',
    shopifyScopes: envVars.SHOPIFY_SCOPES || 'read_orders,write_orders,read_payment_customizations',
    shopifyApiVersion: envVars.SHOPIFY_API_VERSION || '2025-10',
    defaultBlinkEnv: envVars.DEFAULT_BLINK_ENV || 'blink',
    blinkWebhookToleranceSeconds: Number.parseInt(envVars.BLINK_WEBHOOK_TOLERANCE_SECONDS || '300', 10)
  }
}
