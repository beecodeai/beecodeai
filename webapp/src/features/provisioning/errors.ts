/** Stable v1 error codes from ubuntu-auto-installer's BLE control contract. */
export const PROVISIONING_ERROR = {
  authRequired: 'auth.required',
  controlBusy: 'control.busy',
  networkManagerRestarted: 'system.networkmanager_restarted',
  systemInternal: 'system.internal',
  transportDisconnected: 'transport.disconnected',
  transportTimeout: 'transport.timeout',
  wifiActivationFailed: 'wifi.activation_failed',
  wifiActivationTimeout: 'wifi.activation_timeout',
  wifiAuthenticationFailed: 'wifi.authentication_failed',
  wifiNoDefaultRoute: 'wifi.no_default_route',
  wifiNotFound: 'wifi.not_found',
  wifiUnavailable: 'wifi.unavailable',
} as const

const WIFI_TERMINAL_CODES = new Set<string>(Object.values(PROVISIONING_ERROR))

/** Never propagate an adapter/server message unless it is one of the v1 domain codes above. */
export function stableWifiTerminalCode(error: unknown): string {
  const code = error instanceof Error ? error.message : ''
  return WIFI_TERMINAL_CODES.has(code) ? code : PROVISIONING_ERROR.systemInternal
}
