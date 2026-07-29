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
export const ADMISSION_FAILURE_CODE = {
  controlBusy: PROVISIONING_ERROR.controlBusy,
  protocolUnsupported: 'protocol.unsupported',
  transportDisconnected: 'transport.disconnected',
  transportPairingRequired: 'transport.pairing_required',
  transportTimeout: 'transport.timeout',
} as const
export type AdmissionFailureCode =
  (typeof ADMISSION_FAILURE_CODE)[keyof typeof ADMISSION_FAILURE_CODE]
const ADMISSION_FAILURE_CODES = new Set<string>(Object.values(ADMISSION_FAILURE_CODE))

/** Never propagate an adapter/server message unless it is one of the v1 domain codes above. */
export function stableWifiTerminalCode(error: unknown): string {
  const code = error instanceof Error ? error.message : ''
  return WIFI_TERMINAL_CODES.has(code) ? code : PROVISIONING_ERROR.systemInternal
}

/** Admission failures may cross a route transition, so retain only a stable code. */
export function stableAdmissionFailureCode(error: unknown): AdmissionFailureCode {
  const code = error instanceof Error ? error.message : ''
  return ADMISSION_FAILURE_CODES.has(code)
    ? (code as AdmissionFailureCode)
    : ADMISSION_FAILURE_CODE.transportDisconnected
}

export function admissionFailureMessage(code: AdmissionFailureCode | null): string | null {
  if (code === ADMISSION_FAILURE_CODE.controlBusy) return '设备正在被其他手机设置，请稍后重新查找。'
  if (code === ADMISSION_FAILURE_CODE.protocolUnsupported) return '此设备需要更新 App 或设备软件。'
  if (code === ADMISSION_FAILURE_CODE.transportPairingRequired)
    return '配对未完成，请在系统配对提示中确认后重新查找设备。'
  if (code === ADMISSION_FAILURE_CODE.transportTimeout)
    return '连接时间已到，请重新查找设备后重试。'
  if (code === ADMISSION_FAILURE_CODE.transportDisconnected)
    return '设备连接已断开，请重新查找设备。'
  return null
}
