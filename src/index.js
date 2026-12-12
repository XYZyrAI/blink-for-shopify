import path from 'node:path'
import { loadRuntimeConfig } from './config.js'
import { PluginStore } from './storage/store.js'
import { BlinkShopifyPaymentService } from './services/paymentService.js'
import { createAppServer } from './server/app.js'

const config = loadRuntimeConfig()
const store = new PluginStore({ filePath: path.join(config.dataDir, 'store.json') })
const paymentService = new BlinkShopifyPaymentService({
  store,
  shopifyApiVersion: config.shopifyApiVersion
})
const server = createAppServer({ config, store, paymentService })

server.listen(config.port, config.host, () => {
  console.log(`Blink for Shopify listening on http://${config.host}:${config.port}`)
})
