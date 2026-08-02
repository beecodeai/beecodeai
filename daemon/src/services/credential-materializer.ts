/**
 * Credential 物化服务
 *
 * 把 credential 的 env_text 与文件集合写入任务级资源目录，所有 Agent 共享。
 *
 * 文件路径：
 * - env：  {beecodeaiDir}/tasks/{taskId}/credentials/{id}.env
 * - files：{beecodeaiDir}/tasks/{taskId}/credentials/{id}/{filename}
 *
 * 安全写入：
 * - credentials 目录与凭据子目录 0700，文件 0600
 * - 同目录临时文件 O_CREAT|O_EXCL|O_NOFOLLOW 创建，写完 fsync、chmod，再原子 rename
 * - 写后 lstat 校验普通文件/owner/mode；失败删除临时文件，不留半写
 * - 拒绝 symlink、越界文件名、与记录不符的文件大小
 *
 * 生命周期沿用现有触发与清理机制（session start / comment mention 物化，TTL 清理），
 * 不在此处新增失效/重建/启动扫描逻辑。
 */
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
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { getCredential, listCredentialFiles } from '../db/credentials'
import type { DrizzleDb } from '../db/database'
import { decodeBase64Strict, validateCredentialFilename } from '../utils/credential-files'
import { taskCredentialDir, taskCredentialEnv, taskCredentialsDir } from './task-paths'
import { ensureTaskSubvolume } from './task-subvolume'

function currentOwner(): { uid: number | undefined; gid: number | undefined } {
  return { uid: process.getuid?.(), gid: process.getgid?.() }
}

/** 创建或校验 0700 普通目录；拒绝 symlink、非目录、错误 owner；mode 不符时修正为 0700 */
function ensureSecureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = lstatSync(dir)
  if (st.isSymbolicLink()) {
    throw new Error(`[credential-materializer] 拒绝 symlink 目录: ${dir}`)
  }
  if (!st.isDirectory()) {
    throw new Error(`[credential-materializer] 目录不是普通目录: ${dir}`)
  }
  const { uid, gid } = currentOwner()
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`[credential-materializer] 目录 owner 不符: ${dir}`)
  }
  if (gid !== undefined && st.gid !== gid) {
    throw new Error(`[credential-materializer] 目录 group 不符: ${dir}`)
  }
  if ((st.mode & 0o777) !== 0o700) {
    chmodSync(dir, 0o700)
  }
}

/**
 * 同步文件目录到当前 DB 快照：删除不在 keepNames 中的普通文件。
 *
 * 物化是"反映当前 DB 快照"的幂等动作：磁盘上遗留的旧名称（更新/删除/改名后残留）必须清除，
 * 否则旧 secret 会继续可见。遇到 symlink 或非普通文件直接失败（fail-closed），不跟随不删除。
 */
function syncFileDir(fileDir: string, keepNames: Set<string>): void {
  let names: string[]
  try {
    names = readdirSync(fileDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  for (const name of names) {
    const path = join(fileDir, name)
    const st = lstatSync(path)
    if (st.isSymbolicLink()) {
      throw new Error(`[credential-materializer] 拒绝 symlink: ${path}`)
    }
    if (!st.isFile()) {
      throw new Error(`[credential-materializer] 非普通文件: ${path}`)
    }
    if (!keepNames.has(name)) {
      unlinkSync(path)
    }
  }
}

/**
 * 原子安全写入单文件。
 *
 * 同目录随机临时文件 O_CREAT|O_EXCL|O_WRONLY（0600）创建 → 写入 → fsync → chmod 0600
 * → lstat 校验 → rename 到目标。失败清理临时文件，读者只会看到完整旧文件或完整新文件。
 */
function writeFileAtomicSecure(dir: string, filename: string, content: Buffer): void {
  const target = join(dir, filename)
  const tmp = join(dir, `.tmp-${randomUUID()}`)
  let fd: number | undefined
  try {
    fd = openSync(tmp, 'wx', 0o600)
    writeFileSync(fd, content)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined

    const st = lstatSync(tmp)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`[credential-materializer] 临时文件类型异常: ${tmp}`)
    }
    const { uid, gid } = currentOwner()
    if (uid !== undefined && st.uid !== uid) {
      throw new Error(`[credential-materializer] 临时文件 owner 不符: ${tmp}`)
    }
    if (gid !== undefined && st.gid !== gid) {
      throw new Error(`[credential-materializer] 临时文件 group 不符: ${tmp}`)
    }
    if ((st.mode & 0o777) !== 0o600) {
      chmodSync(tmp, 0o600)
    }
    renameSync(tmp, target)
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // 忽略关闭错误
      }
    }
    try {
      unlinkSync(tmp)
    } catch {
      // 忽略清理错误
    }
    throw err
  }
}

/**
 * 物化单个凭据到任务资源目录。
 *
 * 返回物化的文件路径列表（env 文件 + 文件集合）。credential 不存在返回空数组。
 */
export async function materializeCredential(
  db: DrizzleDb,
  taskId: string,
  credentialId: string,
): Promise<string[]> {
  const ds = getCredential(db, credentialId)
  if (!ds) return []
  const files = listCredentialFiles(db, credentialId)

  await ensureTaskSubvolume(taskId)
  const credsDir = taskCredentialsDir(taskId)
  ensureSecureDir(credsDir)

  const paths: string[] = []

  // env 文件
  const envPath = taskCredentialEnv(taskId, credentialId)
  writeFileAtomicSecure(credsDir, `${credentialId}.env`, Buffer.from(ds.env_text, 'utf8'))
  paths.push(envPath)

  // 文件集合：先同步目录到当前 DB 快照（清除磁盘上已移除的旧名称），再写入当前文件
  const fileDir = taskCredentialDir(taskId, credentialId)
  if (files.length > 0) {
    ensureSecureDir(fileDir)
    syncFileDir(fileDir, new Set(files.map((f) => f.name)))
    for (const file of files) {
      const nameErr = validateCredentialFilename(file.name)
      if (nameErr) {
        throw new Error(`[credential-materializer] 非法文件名: ${file.name}`)
      }
      const bytes =
        file.content_encoding === 'base64'
          ? decodeBase64Strict(file.content)
          : Buffer.from(file.content, 'utf8')
      if (bytes === null) {
        throw new Error(`[credential-materializer] 文件内容非法 base64: ${file.name}`)
      }
      if (bytes.length !== file.size_bytes) {
        throw new Error(`[credential-materializer] 文件大小与记录不符: ${file.name}`)
      }
      writeFileAtomicSecure(fileDir, file.name, bytes)
      paths.push(join(fileDir, file.name))
    }
  } else if (existsSync(fileDir)) {
    // 快照为空：清空子目录中所有旧文件并删除目录，确保旧 secret 不再暴露
    ensureSecureDir(fileDir)
    syncFileDir(fileDir, new Set())
    try {
      rmdirSync(fileDir)
    } catch {
      // 目录删除失败不阻塞物化（内容已清空，不暴露 secret）
    }
  }

  return paths
}

/**
 * 物化多个凭据，返回全部物化文件路径列表。
 */
export async function materializeCredentials(
  db: DrizzleDb,
  taskId: string,
  credentialIds: string[],
): Promise<string[]> {
  const paths: string[] = []
  for (const id of credentialIds) {
    const created = await materializeCredential(db, taskId, id)
    paths.push(...created)
  }
  return paths
}
