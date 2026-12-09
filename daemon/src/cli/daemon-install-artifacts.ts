/**
 * daemon 安装落盘工具 — 与平台无关的特权文件操作。
 *
 * 职责：安装/卸载共用的原子写、文件快照与回滚、部署二进制原子放置、桌面端二进制来源解析、安装配置路径。
 * 来源：原 commands/daemon.ts 行 110–115、123–157、197–204、430–441、543–580、660–712（纯搬移，未改行为）。
 * 配合：commands/daemon-install-command.ts、daemon-platform-linux.ts、daemon-platform-macos.ts。
 */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { getDeploymentDir } from '../env-config'
import { removeMacOSQuarantine } from './daemon-service-macos'
import { desktopBinaryPath } from './desktop'
import { operationFailed } from './runtime-services'

interface FileSnapshot {
  content: Buffer
  mode: number
  uid: number
  gid: number
}

export function snapshotRegularFile(path: string): FileSnapshot | null {
  try {
    const metadata = lstatSync(path)
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw operationFailed(`${path} must be a regular file`)
    }
    return {
      content: readFileSync(path),
      mode: metadata.mode & 0o777,
      uid: metadata.uid,
      gid: metadata.gid,
    }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return null
    throw error
  }
}

export function restoreRegularFile(path: string, snapshot: FileSnapshot | null): void {
  if (!snapshot) {
    rmSync(path, { force: true })
    return
  }
  mkdirSync(dirname(path), { recursive: true })
  const temporary = join(dirname(path), `.${randomUUID()}.rollback`)
  try {
    writeFileSync(temporary, snapshot.content, { flag: 'wx', mode: snapshot.mode })
    chownSync(temporary, snapshot.uid, snapshot.gid)
    chmodSync(temporary, snapshot.mode)
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}
export function installConfigPath(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  deployment: string,
): string {
  if (env.BEECODEAI_DIR) return join(env.BEECODEAI_DIR, 'daemon-config.json')
  return join(getDeploymentDir(deployment, home), 'daemon-config.json')
}
export function writeRootFileAtomic(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 })
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode })
    chownSync(temporary, 0, 0)
    chmodSync(temporary, mode)
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}
/** 把当前二进制原子放入部署目录，owner 为安装用户。 */
export function placeDeploymentBinary(
  source: string,
  destination: string,
  uid: number,
  gid: number,
): void {
  const binDir = dirname(destination)
  mkdirSync(binDir, { recursive: true, mode: 0o755 })
  chownSync(dirname(binDir), uid, gid)
  chownSync(binDir, uid, gid)
  const temporary = join(binDir, `.beecodeai.${randomUUID()}.tmp`)
  try {
    copyFileSync(source, temporary)
    chmodSync(temporary, 0o755)
    chownSync(temporary, uid, gid)
    renameSync(temporary, destination)
    if (process.platform === 'darwin') removeMacOSQuarantine(destination)
  } finally {
    rmSync(temporary, { force: true })
  }
}
/** 复制 release 二进制为 root-owned 桌面端副本（原子 rename）。 */
export function copyRootExecutable(source: string, destination: string): void {
  const directory = dirname(destination)
  mkdirSync(directory, { recursive: true, mode: 0o755 })
  const temporary = join(directory, `.${randomUUID()}.tmp`)
  try {
    copyFileSync(source, temporary)
    chmodSync(temporary, 0o755)
    chownSync(temporary, 0, 0)
    renameSync(temporary, destination)
    if (process.platform === 'darwin') removeMacOSQuarantine(destination)
  } finally {
    rmSync(temporary, { force: true })
  }
}
/**
 * 读取桌面端二进制的构建号：跑 `version` 子命令。认不出的副本会失败返回 null，
 * 从而被拒绝复用（§7.1）。
 */
export function probeDesktopBuildId(executable: string): string | null {
  try {
    if (!existsSync(executable)) return null
    const value = execFileSync(executable, ['version'], { encoding: 'utf8' }).trim()
    return value === '' ? null : value
  } catch {
    return null
  }
}

export interface DesktopExecutableResolution {
  executable: string
  source: 'desktop-executable' | 'env' | 'adjacent' | 'installed'
}

/**
 * Linux 桌面端二进制来源解析（§7.1）：① --desktop-executable ② BEECODEAI_DESKTOP_BINARY
 * ③ 与 daemon 同目录的 beecodeai-desktop ④ 已装 libexec（仅当 `version` 可读且值 ==
 * 当前接入器 buildId）。都取不到明确失败，绝不静默复用旧副本。
 */
export function resolveDesktopExecutable(input: {
  explicit?: string
  envValue?: string
  selfExecutable: string
  deployment: string
  buildId: string | null
  exists?: (path: string) => boolean
  readDesktopBuildId?: (executable: string) => string | null
}): DesktopExecutableResolution {
  const explicit = input.explicit?.trim()
  if (explicit) return { executable: resolve(explicit), source: 'desktop-executable' }
  const fromEnv = input.envValue?.trim()
  if (fromEnv) return { executable: resolve(fromEnv), source: 'env' }
  const exists = input.exists ?? existsSync
  const readDesktopBuildId = input.readDesktopBuildId ?? probeDesktopBuildId
  const adjacent = join(dirname(input.selfExecutable), 'beecodeai-desktop')
  if (exists(adjacent)) return { executable: adjacent, source: 'adjacent' }
  const installed = desktopBinaryPath(input.deployment)
  if (
    exists(installed) &&
    input.buildId !== null &&
    readDesktopBuildId(installed) === input.buildId
  ) {
    return { executable: installed, source: 'installed' }
  }
  throw operationFailed(
    `无法解析桌面端二进制：已尝试 --desktop-executable、BEECODEAI_DESKTOP_BINARY、${adjacent} 与已装 ${installed}（要求 version == 当前接入器 buildId ${input.buildId ?? '未知'}）；请显式传入 --desktop-executable`,
  )
}
