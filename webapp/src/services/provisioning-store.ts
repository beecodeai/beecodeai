import { create } from 'zustand'

export type ProvisioningConnection =
  | 'idle'
  | 'discovering'
  | 'connecting'
  | 'ready'
  | 'disconnected'
export type ProvisioningWifi = 'idle' | 'scanning' | 'connecting' | 'connected' | 'failed'

interface ProvisioningState {
  connection: ProvisioningConnection
  wifi: ProvisioningWifi
  deviceName: string | null
  message: string | null
  foreground: boolean
  pendingWifiResult: 'connected' | 'failed' | 'disconnected' | null
}

interface ProvisioningActions {
  setConnection: (connection: ProvisioningConnection) => void
  setWifi: (wifi: ProvisioningWifi) => void
  setDeviceName: (deviceName: string | null) => void
  setMessage: (message: string | null) => void
  setForeground: (foreground: boolean) => void
  setPendingWifiResult: (pendingWifiResult: 'connected' | 'failed' | 'disconnected' | null) => void
  reset: () => void
}

const INITIAL_STATE: ProvisioningState = {
  connection: 'idle',
  wifi: 'idle',
  deviceName: null,
  message: null,
  foreground: true,
  pendingWifiResult: null,
}

/** Cross-page, in-memory product state. BLE handles and credentials stay in the session service/form. */
export const useProvisioningStore = create<ProvisioningState & ProvisioningActions>()((set) => ({
  ...INITIAL_STATE,
  setConnection: (connection) => set({ connection }),
  setWifi: (wifi) => set({ wifi }),
  setDeviceName: (deviceName) => set({ deviceName }),
  setMessage: (message) => set({ message }),
  setForeground: (foreground) => set({ foreground }),
  setPendingWifiResult: (pendingWifiResult) => set({ pendingWifiResult }),
  reset: () => set((state) => ({ ...INITIAL_STATE, foreground: state.foreground })),
}))
