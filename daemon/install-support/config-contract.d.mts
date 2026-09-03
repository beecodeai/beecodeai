export interface CanonicalComputerConfig {
  computerId: number
  serverUrl: string
}
export const DAEMON_INSTALL_CONFIG_PREFIX: 'beecodeai_'
export function parseComputerConfig(value: unknown): CanonicalComputerConfig
export function parseComputerConfigText(text: string): CanonicalComputerConfig
export function parseDaemonInstallConfig(text: string): CanonicalComputerConfig
export function assertInstallPreflight(input: {
  path: string
  expected: CanonicalComputerConfig
  uid: number
  gid: number
}): Promise<{ existing: boolean; config: CanonicalComputerConfig | null }>
export function prepareComputerConfigWrite(
  path: string,
  value: CanonicalComputerConfig,
  owner?: {
    uid?: number
    gid?: number
    dataRoot?: string
    expectedSnapshot?: { existing: boolean; config: CanonicalComputerConfig | null }
  },
): Promise<{ commit(): Promise<void>; abort(): Promise<void> }>
export function writeComputerConfigAtomic(
  path: string,
  value: CanonicalComputerConfig,
  owner?: {
    uid?: number
    gid?: number
    dataRoot?: string
    expectedSnapshot?: { existing: boolean; config: CanonicalComputerConfig | null }
  },
): Promise<void>
