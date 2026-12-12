import net from 'node:net'

const PRIVATE_V4_RANGES = [
  [0x00000000, 0x00ffffff], // 0.0.0.0/8
  [0x0a000000, 0x0affffff], // 10.0.0.0/8
  [0x64400000, 0x647fffff], // 100.64.0.0/10 CGNAT
  [0x7f000000, 0x7fffffff], // 127.0.0.0/8 loopback
  [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 link-local / cloud metadata
  [0xac100000, 0xac1fffff], // 172.16.0.0/12
  [0xc0000000, 0xc00000ff], // 192.0.0.0/24
  [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16
  [0xc6120000, 0xc613ffff], // 198.18.0.0/15
  [0xe0000000, 0xffffffff]  // multicast & reserved
]

function ipv4ToInt (ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return null
  }
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0
}

/**
 * Returns true if an IPv4 or IPv6 literal is loopback, private, link-local, or reserved.
 */
export function isPrivateOrReservedIp (ip) {
  const normalized = String(ip || '').replace(/^\[|\]$/g, '').toLowerCase()
  const ipType = net.isIP(normalized)
  if (ipType === 4) {
    const val = ipv4ToInt(normalized)
    if (val === null) return true
    return PRIVATE_V4_RANGES.some(([start, end]) => val >= start && val <= end)
  }
  if (ipType === 6) {
    if (normalized === '::1' || normalized === '::') return true
    if (normalized.startsWith('::ffff:')) {
      return isPrivateOrReservedIp(normalized.slice(7))
    }
    if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) {
      return true
    }
    return false
  }
  return false
}

/**
 * Validates an outbound URL against SSRF rules.
 * Requires HTTPS (unless allowHttpLocalhost is explicitly enabled for tests), forbids embedded credentials,
 * and rejects localhost, internal domains, and private/reserved IP literals.
 */
export function validateOutboundUrl (rawUrl, options = {}) {
  const { allowHttpLocalhost = false } = options
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { allowed: false, reason: 'Invalid URL format' }
  }

  if (parsed.username || parsed.password) {
    return { allowed: false, reason: 'Credentials in URL are not allowed' }
  }

  const hostname = parsed.hostname.toLowerCase()
  const isLocalHostName = hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.internal')
  const isLoopbackIp = hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'

  if (allowHttpLocalhost && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && (isLocalHostName || isLoopbackIp)) {
    return { allowed: true, url: parsed }
  }

  if (parsed.protocol !== 'https:') {
    return { allowed: false, reason: 'Only HTTPS URLs are permitted' }
  }

  if (isLocalHostName) {
    return { allowed: false, reason: 'Local and internal hostnames are not permitted' }
  }

  if (net.isIP(hostname.replace(/^\[|\]$/g, '')) !== 0 && isPrivateOrReservedIp(hostname)) {
    return { allowed: false, reason: 'Private or reserved IP addresses are not permitted' }
  }

  return { allowed: true, url: parsed }
}
