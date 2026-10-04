/**
 * Version helpers shared by the runtime version loaders and the update check.
 *
 * Runtime CLIs print versions in inconsistent shapes, e.g.
 *   claude    2.1.289 (Claude Code)
 *   codex     codex-cli 0.160.0
 *   goose     " 1.53.0"
 *   ccusage   ccusage 20.0.26
 * Normalizing here keeps both the displayed version and the update comparison consistent.
 */

/** Extract the first semantic version (x.y.z with optional prerelease suffix). */
export function extractSemver(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined
  return raw.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)?.[1]
}

interface ParsedVersion {
  major: number
  minor: number
  patch: number
  prerelease: (string | number)[]
}

function parseVersion(raw: string | undefined | null): ParsedVersion | undefined {
  const match = extractSemver(raw)?.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/)
  if (!match) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]
      ? match[4].split('.').map((id) => (/^\d+$/.test(id) ? Number(id) : id))
      : [],
  }
}

/** Standard semver precedence; returns a positive number when a is newer than b. */
export function compareSemver(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return 0
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
  if (left.prerelease.length === 0) return 1
  if (right.prerelease.length === 0) return -1
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const x = left.prerelease[index]
    const y = right.prerelease[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x > y ? 1 : -1
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x > y ? 1 : -1
  }
  return 0
}

/** True when latest is a strictly newer version than installed. */
export function isNewerVersion(
  latest: string | undefined | null,
  installed: string | undefined | null,
): boolean {
  if (!latest || !installed) return false
  return compareSemver(latest, installed) > 0
}
