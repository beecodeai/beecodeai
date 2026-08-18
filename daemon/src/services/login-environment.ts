import { realpathSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

export interface LoginEnvironmentFingerprint {
  readonly value: string
}

export interface LoginEnvironmentCollectorOptions {
  cwd: string
  key: string
}

interface ManagerOptions {
  collect: (options: LoginEnvironmentCollectorOptions) => Promise<Record<string, string>>
  fingerprint: (options: LoginEnvironmentCollectorOptions) => LoginEnvironmentFingerprint
}

interface Snapshot {
  env: Readonly<Record<string, string>>
  fingerprint: LoginEnvironmentFingerprint
}

export function createLoginEnvironmentFingerprint(cwd: string): LoginEnvironmentFingerprint {
  const canonicalCwd = canonicalPath(cwd)
  const source = process.env
  const shell = source.SHELL || '/bin/bash'
  const home = source.HOME || ''
  const executable = statFingerprint(shell)
  const files = shell.endsWith('/zsh')
    ? [
        '/etc/zshenv',
        '/etc/zprofile',
        '/etc/zshrc',
        '/etc/zlogin',
        `${home}/.zshenv`,
        `${home}/.zprofile`,
        `${home}/.zshrc`,
        `${home}/.zlogin`,
      ]
    : [
        '/etc/profile',
        '/etc/bash.bashrc',
        `${home}/.bash_profile`,
        `${home}/.bash_login`,
        `${home}/.profile`,
        `${home}/.bashrc`,
      ]
  return {
    value: JSON.stringify({
      shell: realpathOrValue(shell),
      home,
      cwd: canonicalCwd,
      executable,
      files: files.sort().map((file) => [file, statFingerprint(file)]),
    }),
  }
}

export class LoginEnvironmentManager {
  private readonly snapshots = new Map<string, Snapshot>()
  private readonly inFlight = new Map<string, Promise<Readonly<Record<string, string>>>>()

  constructor(private readonly options: ManagerOptions) {}

  getGlobal(cwd: string): Promise<Readonly<Record<string, string>>> {
    return this.get('global', cwd)
  }

  getRepo(repoId: number | string, cwd: string): Promise<Readonly<Record<string, string>>> {
    return this.get(`repo:${repoId}`, cwd)
  }

  getAgentWorkdir(
    taskId: number | string,
    agentId: number | string,
    cwd: string,
  ): Promise<Readonly<Record<string, string>>> {
    return this.get(`agent:${taskId}:${agentId}`, cwd)
  }

  clear(): void {
    this.snapshots.clear()
  }

  private get(scope: string, cwd: string): Promise<Readonly<Record<string, string>>> {
    const canonicalCwd = canonicalPath(cwd)
    const key = `${scope}:${canonicalCwd}`
    const fingerprint = this.options.fingerprint({ cwd: canonicalCwd, key })
    const cached = this.snapshots.get(key)
    if (cached?.fingerprint.value === fingerprint.value) return Promise.resolve(cached.env)
    const pending = this.inFlight.get(key)
    if (pending) return pending
    const collection = this.options
      .collect({ cwd: canonicalCwd, key })
      .then((env) => {
        const after = this.options.fingerprint({ cwd: canonicalCwd, key })
        if (after.value !== fingerprint.value) {
          throw new Error(`login environment changed while collecting: ${canonicalCwd}`)
        }
        const immutable = Object.freeze({ ...env })
        this.snapshots.set(key, { env: immutable, fingerprint: after })
        return immutable
      })
      .finally(() => this.inFlight.delete(key))
    this.inFlight.set(key, collection)
    return collection
  }
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function realpathOrValue(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function statFingerprint(path: string): string {
  try {
    const stat = statSync(path, { bigint: true })
    if (!stat.isFile() && !stat.isDirectory()) return `type:${stat.mode}`
    return `present:${stat.size}:${stat.mtimeNs}`
  } catch {
    return 'missing'
  }
}
