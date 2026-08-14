import { isIP } from 'node:net'

export function validateAcceptanceHost(value) {
  if (!value || value !== value.trim() || /[\s/:?#@\[\]]/.test(value)) {
    throw new Error('Host must be one IPv4 address or hostname without scheme, port, or path')
  }
  const lower = value.toLowerCase()
  if (lower === 'localhost' || lower.endsWith('.')) {
    throw new Error('Host must be a concrete non-loopback LAN address')
  }
  const ipVersion = isIP(value)
  if (ipVersion === 4) {
    const octets = value.split('.').map(Number)
    if (
      octets[0] === 0 ||
      octets[0] === 127 ||
      (octets[0] >= 224 && octets[0] <= 239) ||
      octets.every((octet) => octet === 255)
    ) {
      throw new Error('Host must be a concrete unicast non-loopback LAN address')
    }
    return value
  }
  if (ipVersion !== 0) throw new Error('IPv6 LAN hosts are not supported by this runner')
  const hostname =
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/i
  if (!hostname.test(value)) throw new Error('Host must be one IPv4 address or hostname')
  return value
}
