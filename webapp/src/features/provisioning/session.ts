import type { ProvisioningClient } from './protocol/client'

let activeClient: ProvisioningClient | null = null

export function setProvisioningClient(client: ProvisioningClient): void {
  activeClient = client
}

export function getProvisioningClient(): ProvisioningClient | null {
  return activeClient
}

export async function clearProvisioningClient(): Promise<void> {
  const client = activeClient
  activeClient = null
  await client?.close()
}
