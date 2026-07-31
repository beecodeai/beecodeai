import { create } from 'zustand'
import type { AdmissionFailureCode } from '@/features/provisioning/errors'

export type ProvisioningConnection =
  | 'idle'
  | 'discovering'
  | 'connecting'
  | 'ready'
  | 'disconnected'
export type ProvisioningWifi = 'idle' | 'scanning' | 'connecting' | 'connected' | 'failed'
export interface WifiTerminalResult {
  status: 'connected' | 'failed' | 'disconnected'
  code: string | null
}

export interface ProvisioningDeviceInfo {
  hostname: string | null
  vendor: string | null
  model: string | null
  os_name: string | null
  os_version: string | null
}

interface ProvisioningState {
  connection: ProvisioningConnection
  wifi: ProvisioningWifi
  deviceName: string | null
  deviceInfo: ProvisioningDeviceInfo | null
  message: string | null
  admissionFailure: AdmissionFailureCode | null
  foreground: boolean
  pendingWifiResult: WifiTerminalResult | null
}

interface ProvisioningActions {
  setConnection: (connection: ProvisioningConnection) => void
  setWifi: (wifi: ProvisioningWifi) => void
  setDeviceName: (deviceName: string | null) => void
  setDeviceInfo: (deviceInfo: ProvisioningDeviceInfo | null) => void
  setMessage: (message: string | null) => void
  setAdmissionFailure: (admissionFailure: AdmissionFailureCode | null) => void
  setForeground: (foreground: boolean) => void
  setPendingWifiResult: (pendingWifiResult: WifiTerminalResult | null) => void
  reset: () => void
}

const INITIAL_STATE: ProvisioningState = {
  connection: 'idle',
  wifi: 'idle',
  deviceName: null,
  deviceInfo: null,
  message: null,
  admissionFailure: null,
  foreground: true,
  pendingWifiResult: null,
}

/** Cross-page, in-memory product state. BLE handles and credentials stay in the session service/form. */
export const useProvisioningStore = create<ProvisioningState & ProvisioningActions>()((set) => ({
  ...INITIAL_STATE,
  setConnection: (connection) => set({ connection }),
  setWifi: (wifi) => set({ wifi }),
  setDeviceName: (deviceName) => set({ deviceName }),
  setDeviceInfo: (deviceInfo) => set({ deviceInfo }),
  setMessage: (message) => set({ message }),
  setAdmissionFailure: (admissionFailure) => set({ admissionFailure }),
  setForeground: (foreground) => set({ foreground }),
  setPendingWifiResult: (pendingWifiResult) => set({ pendingWifiResult }),
  reset: () => set((state) => ({ ...INITIAL_STATE, foreground: state.foreground })),
}))
