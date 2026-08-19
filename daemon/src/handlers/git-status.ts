/** Git status read through the user login environment. */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { LoginShellCommandError, runLoginShellProcess } from '../services/login-shell'
import { getRepoLoginEnvironment } from '../services/login-shell'

const GIT_STATUS_TIMEOUT_MS = 5_000
const GIT_STATUS_OUTPUT_LIMIT = 1_000_000

export type GitBranch =
  | { kind: 'branch'; name: string }
  | { kind: 'detached'; oid: string }
  | { kind: 'unborn'; name: string }
export interface GitChange {
  code: string
  path: string
  oldPath?: string
}
export type GitStatus =
  | { status: 'git'; branch: GitBranch; isClean: boolean; changes: GitChange[] }
  | { status: 'not_git' }
  | {
      status: 'error'
      reason: 'timeout' | 'output_limit' | 'git_not_found' | 'command_failed'
      message: string
    }

export function parseGitStatus(output: Buffer): Extract<GitStatus, { status: 'git' }> {
  const records = splitNullTerminatedRecords(output)
  const headers = new Map<string, string>()
  const changes: GitChange[] = []
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!
    if (record.startsWith('# ')) {
      const separator = record.indexOf(' ', 2)
      if (separator === -1) throw new Error(`Invalid git status header: ${record}`)
      headers.set(record.slice(2, separator), record.slice(separator + 1))
      continue
    }
    const type = record[0]
    if (type === '?') {
      changes.push({ code: '??', path: record.slice(2) })
      continue
    }
    if (type === '1' || type === 'u') {
      const fields = record.split(' ')
      const code = fields[1]
      const path = pathAfterFields(record, type === '1' ? 8 : 10)
      if (!path || !code) throw new Error(`Invalid git status record: ${record}`)
      changes.push({ code, path })
      continue
    }
    if (type === '2') {
      const code = record.split(' ')[1]
      const path = pathAfterFields(record, 9)
      const oldPath = records[++index]
      if (!path || !oldPath || !code) throw new Error(`Invalid git rename record: ${record}`)
      changes.push({ code, path, oldPath })
      continue
    }
    if (record) throw new Error(`Unsupported git status record: ${record}`)
  }
  const head = headers.get('branch.head')
  const oid = headers.get('branch.oid')
  const branch: GitBranch =
    head === '(detached)' && oid && oid !== '(initial)'
      ? { kind: 'detached', oid }
      : oid === '(initial)' && head
        ? { kind: 'unborn', name: head }
        : head && !head.startsWith('(')
          ? { kind: 'branch', name: head }
          : (() => {
              throw new Error('Git status did not provide a branch header')
            })()
  return { status: 'git', branch, isClean: changes.length === 0, changes }
}

function splitNullTerminatedRecords(output: Buffer): string[] {
  const records: string[] = []
  let start = 0
  for (
    let separator = output.indexOf(0, start);
    separator !== -1;
    separator = output.indexOf(0, start)
  ) {
    records.push(output.subarray(start, separator).toString('utf8'))
    start = separator + 1
  }
  if (start !== output.length) throw new Error('Git status output was not NUL terminated')
  return records
}

function pathAfterFields(record: string, fieldCount: number): string | undefined {
  let offset = -1
  for (let index = 0; index < fieldCount; index += 1) {
    offset = record.indexOf(' ', offset + 1)
    if (offset === -1) return undefined
  }
  return record.slice(offset + 1)
}

export async function getGitStatus(
  workDir: string,
  markerDir: string = workDir,
  options: { repoId?: number | string } = {},
): Promise<GitStatus> {
  if (!existsSync(join(markerDir, '.git'))) return { status: 'not_git' }
  try {
    const resolvedEnv =
      options.repoId === undefined
        ? undefined
        : await getRepoLoginEnvironment(options.repoId, workDir)
    const result = await runLoginShellProcess({
      cwd: workDir,
      executable: 'git',
      args: ['status', '--porcelain=v2', '--branch', '-z'],
      timeoutMs: GIT_STATUS_TIMEOUT_MS,
      maxOutputBytes: GIT_STATUS_OUTPUT_LIMIT,
      maxStderrBytes: GIT_STATUS_OUTPUT_LIMIT,
      captureStdout: true,
      captureStderr: true,
      resolvedEnv,
      label: 'git status',
    })
    return parseGitStatus(result.stdout)
  } catch (error) {
    const command = error instanceof LoginShellCommandError ? error : undefined
    const reason =
      command?.kind === 'timeout'
        ? 'timeout'
        : command?.kind === 'output_overflow'
          ? 'output_limit'
          : command?.kind === 'nonzero_exit' && command.exitCode === 127
            ? 'git_not_found'
            : 'command_failed'
    const detail = command?.stderr?.toString('utf8').trim()
    return {
      status: 'error',
      reason,
      message: detail || (error instanceof Error ? error.message : String(error)),
    }
  }
}
