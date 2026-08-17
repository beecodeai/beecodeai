import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

export interface ProcessIdentity {
  state: string
  starttime: number
}

export function parseDarwinBootIdentity(output: string): string {
  const match = output.match(/\{\s*sec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)\s*\}/)
  if (!match) throw new Error('invalid macOS kern.boottime identity')
  return `darwin:${match[1]}:${match[2]}`
}

export function parseDarwinProcessIdentity(output: string): ProcessIdentity {
  const match = output.trim().match(/^(\S+)\s+(.+)$/)
  const starttime = match ? Date.parse(match[2]!) : Number.NaN
  if (!match || !Number.isSafeInteger(starttime) || starttime < 0) {
    throw new Error('invalid macOS process identity')
  }
  return { state: match[1]!, starttime }
}

export function readSystemBootIdentity(): string {
  if (process.platform === 'linux') {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
  }
  if (process.platform === 'darwin') {
    return parseDarwinBootIdentity(
      execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8' }),
    )
  }
  throw new Error(`message writer leases are unsupported on ${process.platform}`)
}

export function readProcessIdentity(pid: number): ProcessIdentity {
  if (process.platform === 'linux') return readLinuxProcessIdentity(pid)
  if (process.platform === 'darwin') {
    try {
      return parseDarwinProcessIdentity(
        execFileSync('/bin/ps', ['-p', String(pid), '-o', 'state=', '-o', 'lstart='], {
          encoding: 'utf8',
          env: { ...process.env, LC_ALL: 'C' },
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      )
    } catch (error) {
      if ((error as { status?: number }).status === 1) {
        throw Object.assign(new Error(`process does not exist: ${pid}`), { code: 'ENOENT' })
      }
      throw error
    }
  }
  throw new Error(`message writer leases are unsupported on ${process.platform}`)
}

function readLinuxProcessIdentity(pid: number): ProcessIdentity {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const afterComm = stat
    .slice(stat.lastIndexOf(')') + 2)
    .trim()
    .split(/\s+/)
  const state = afterComm[0]
  const starttime = Number(afterComm[19])
  if (!state || !Number.isSafeInteger(starttime) || starttime < 0) {
    throw new Error(`invalid /proc/${pid}/stat process identity`)
  }
  return { state, starttime }
}
