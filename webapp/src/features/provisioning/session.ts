import { useProvisioningStore } from '@/services/provisioning-store'
import type { BleTransport } from './ble/transport'
import type { ProvisioningClient } from './protocol/client'

let activeClient: ProvisioningClient | null = null
let activeTransport: BleTransport | null = null

export function setProvisioningTransport(transport: BleTransport): void {
  activeTransport = transport
}

export function getProvisioningTransport(): BleTransport | null {
  return activeTransport
}

export function setProvisioningClient(client: ProvisioningClient): void {
  activeClient = client
}

export function getProvisioningClient(): ProvisioningClient | null {
  return activeClient
}

export async function clearProvisioningClient(): Promise<void> {
  const client = activeClient
  activeClient = null
  activeTransport = null
  useProvisioningStore.getState().reset()
  await client?.close()
}
