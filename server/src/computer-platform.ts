export type CanonicalComputerPlatform = 'linux' | 'macos' | 'windows' | 'android'

export function canonicalComputerPlatform(value: string | null): CanonicalComputerPlatform | null {
  if (value === 'linux') return 'linux'
  if (value === 'darwin' || value === 'macos') return 'macos'
  if (value === 'win32' || value === 'windows') return 'windows'
  if (value === 'android') return 'android'
  return null
}
