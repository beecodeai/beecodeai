export const CANONICAL_PLATFORMS = Object.freeze(['linux', 'macos', 'windows'])

export function canonicalPlatform(value) {
  if (value === 'linux') return 'linux'
  if (value === 'darwin' || value === 'macos') return 'macos'
  if (value === 'win32' || value === 'windows') return 'windows'
  return null
}

export function isCanonicalPlatform(value) {
  return CANONICAL_PLATFORMS.includes(value)
}
