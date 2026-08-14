export interface CanonicalComputerConfig {
  computerId: string
  serverUrl: string
}
export function parseComputerConfig(value: unknown): CanonicalComputerConfig
export function parseComputerConfigText(text: string): CanonicalComputerConfig
export function assertInstallPreflight(input: {
  path: string
  expected: CanonicalComputerConfig
  uid: number
  gid: number
}): Promise<{ existing: boolean; config: CanonicalComputerConfig | null }>
export function writeComputerConfigAtomic(
  path: string,
  value: CanonicalComputerConfig,
  owner?: { uid?: number; gid?: number; dataRoot?: string },
): Promise<void>
