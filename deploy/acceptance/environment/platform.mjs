export const CANONICAL_PLATFORMS = Object.freeze(['linux', 'macos', 'windows'])

export function isCanonicalPlatform(value) {
  return CANONICAL_PLATFORMS.includes(value)
}
