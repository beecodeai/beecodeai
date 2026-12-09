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
import { taskAgentCredentialsDir, taskAgentsDir } from '../services/task-paths'
import type { CredentialMaterialization } from './server-client'
import { isSafeFileName } from './server-client-contract'
import type { EnsureSessionRequest } from './session-manager-contract'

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

/** 凭证落盘的目录来源；默认取 task 数据根，测试可注入自己的临时目录。 */
export interface TaskAgentCredentialPaths {
  /** 任务下的 Agent 数据根：按凭证撤销时用它枚举 Agent */
  agentsDir(taskId: number): string
  /** 某个 Task Agent 的凭证根 */
  credentialsDir(taskId: number, agentId: number): string
}

const defaultPaths: TaskAgentCredentialPaths = {
  agentsDir: taskAgentsDir,
  credentialsDir: taskAgentCredentialsDir,
}

/**
 * Task Agent 的凭证文件写入 / 裁剪 / 删除。
 *
 * 归属是 Task Agent（一个 Agent 有多个会话，同一时刻只有一个活的），不是会话：
 * - 会话终态不删，任务关闭 / 删任务根时清掉；
 * - 同一 Agent 的多个会话共用一份，后取用覆盖旧内容；
 * - 目录 0700、文件 0600。
 */
export class SessionCredentialWriter {
  constructor(private readonly paths: TaskAgentCredentialPaths = defaultPaths) {}

  async materialize(
    request: EnsureSessionRequest,
    credential: CredentialMaterialization,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) throw new DOMException('Session preparation aborted', 'AbortError')
    const agentRoot = this.paths.credentialsDir(request.taskId, request.agentId)
    ensureDirectory(agentRoot, true)
    const credentialRoot = join(agentRoot, safeComponent(String(credential.credentialId)))
    ensureDirectory(credentialRoot)
    // env 与用户文件分目录：env 在凭证根、用户文件在 files/ 子目录，结构性不撞名。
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

  /** 按任务当前声明的凭证列表裁剪该 Agent 的落盘副本（撤回后即使 Daemon 离线，下次准备也清掉）。 */
  async prune(request: EnsureSessionRequest, declaredIds: readonly number[]): Promise<void> {
    const agentRoot = this.paths.credentialsDir(request.taskId, request.agentId)
    if (!existsSync(agentRoot)) return
    ensureDirectory(agentRoot, true)
    const keep = new Set(declaredIds.map((id) => String(id)))
    for (const name of readdirSync(agentRoot)) {
      if (keep.has(name)) continue
      rmSync(join(agentRoot, safeComponent(name)), { recursive: true, force: true })
    }
  }

  /** 删掉该任务下所有 Agent 的某个凭证副本；返回删了几个目录（不存在也算成功）。 */
  async cleanupCredential(taskId: number, credentialId: number): Promise<number> {
    const agentsRoot = this.paths.agentsDir(taskId)
    if (!existsSync(agentsRoot)) return 0
    let cleaned = 0
    for (const name of readdirSync(agentsRoot)) {
      if (!/^[1-9][0-9]*$/.test(name)) continue
      const agentId = Number(name)
      if (!Number.isSafeInteger(agentId)) continue
      const target = join(this.paths.credentialsDir(taskId, agentId), String(credentialId))
      if (!existsSync(target)) continue
      rmSync(target, { recursive: true, force: true })
      cleaned += 1
    }
    return cleaned
  }
}
