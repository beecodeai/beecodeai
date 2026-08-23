import { execFileSync } from 'node:child_process'
import type { RuntimeVerificationDaemonIdentity } from './report'

interface SourceIdentity {
  readonly gitSha: string
  readonly dirty: boolean
}

export function resolveRuntimeVerificationDaemonIdentity(options: {
  readonly buildId: string | undefined
  readonly buildGitSha: string | undefined
  readonly resolveSource: () => SourceIdentity
}): RuntimeVerificationDaemonIdentity {
  if (options.buildId) {
    if (!options.buildGitSha) {
      throw new Error('Daemon build is missing its embedded full Git SHA')
    }
    return { kind: 'build', buildId: options.buildId, gitSha: options.buildGitSha }
  }
  const source = options.resolveSource()
  return { kind: 'source', ...source }
}

export function resolveSourceRuntimeVerificationIdentity(
  cwd = import.meta.dirname,
): SourceIdentity {
  const gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
  const status = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' })
  return { gitSha, dirty: status.trim().length > 0 }
}
