import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { CredentialMaterialization } from './server-client'
import { isSafeFileName } from './server-client-contract'
import type { EnsureSessionRequest } from './session-manager'

function safeComponent(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value))
    throw new Error('Invalid credential materialization identifier')
  return value
}

function ensureDirectory(path: string, recursive = false): void {
  if (!existsSync(path)) mkdirSync(path, { recursive, mode: 0o700 })
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Invalid credential directory')
  if (process.getuid && stat.uid !== process.getuid()) throw new Error('Invalid credential owner')
  if (process.getgid && stat.gid !== process.getgid()) throw new Error('Invalid credential group')
  chmodSync(path, 0o700)
}

function writeAtomic(directory: string, name: string, content: Buffer): void {
  if (!isSafeFileName(name)) throw new Error('Invalid credential file name')
  const temp = join(directory, `.tmp-${randomUUID()}`)
  const target = join(directory, name)
  if (existsSync(target)) {
    const targetStat = lstatSync(target)
    if (targetStat.isSymbolicLink() || !targetStat.isFile())
      throw new Error('Invalid credential file target')
  }
  let fd: number | undefined
  try {
    fd = openSync(temp, 'wx', 0o600)
    writeFileSync(fd, content)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, target)
    chmodSync(target, 0o600)
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    rmSync(temp, { force: true })
    throw error
  }
}

export class SessionCredentialWriter {
  constructor(private readonly root: string) {}

  async materialize(
    request: EnsureSessionRequest,
    credential: CredentialMaterialization,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) throw new DOMException('Session preparation aborted', 'AbortError')
    ensureDirectory(this.root, true)
    const sessionRoot = join(this.root, safeComponent(String(request.sessionId)))
    ensureDirectory(sessionRoot)
    const credentialRoot = join(sessionRoot, safeComponent(String(credential.credentialId)))
    ensureDirectory(credentialRoot)
    // env 与用户文件分目录（Boss 214826）：env 在凭证根、用户文件在 files/ 子目录，结构性不撞名。
    if (credential.envText.length > 0)
      writeAtomic(credentialRoot, 'credential.env', Buffer.from(credential.envText, 'utf8'))
    if (credential.files.length > 0) {
      const filesRoot = join(credentialRoot, 'files')
      ensureDirectory(filesRoot)
      for (const file of credential.files) {
        if (signal.aborted) throw new DOMException('Session preparation aborted', 'AbortError')
        const content =
          file.contentEncoding === 'base64'
            ? Buffer.from(file.content, 'base64')
            : Buffer.from(file.content, 'utf8')
        writeAtomic(filesRoot, file.name, content)
      }
    }
  }

  async rollback(sessionId: number): Promise<void> {
    ensureDirectory(this.root, true)
    rmSync(join(this.root, safeComponent(String(sessionId))), { recursive: true, force: true })
  }

  async prune(sessionId: number, declaredIds: readonly number[]): Promise<void> {
    ensureDirectory(this.root, true)
    const sessionRoot = join(this.root, safeComponent(String(sessionId)))
    if (!existsSync(sessionRoot)) return
    const keep = new Set(declaredIds.map((id) => String(id)))
    for (const name of readdirSync(sessionRoot)) {
      if (!keep.has(name))
        rmSync(join(sessionRoot, safeComponent(name)), { recursive: true, force: true })
    }
  }

  async cleanupCredential(sessionId: number, credentialId: number): Promise<void> {
    rmSync(join(this.root, safeComponent(String(sessionId)), safeComponent(String(credentialId))), {
      recursive: true,
      force: true,
    })
  }
}
