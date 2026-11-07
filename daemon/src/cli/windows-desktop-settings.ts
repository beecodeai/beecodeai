import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** Windows 桌面端设置文件；与 Rust 侧 `desktop/settings.rs` 共用同一 schema。 */
export interface StoredWindowsDesktopSettings {
  keepAwake?: boolean
  runAsAdmin?: boolean
}

/** 只依赖任务定义里的 RunLevel，避免与 daemon-service-windows 形成运行时循环 import。 */
export interface WindowsRunLevelTask {
  definition: { runLevel: string } | null
}

export function windowsDesktopSettingsPath(dataRoot: string): string {
  return join(dataRoot, 'desktop-settings.json')
}

/** 缺失/损坏返回 null；存在但没写 runAsAdmin 时返回对象（由调用方按任务 RunLevel 推导）。 */
export async function readWindowsDesktopSettings(
  path: string,
): Promise<StoredWindowsDesktopSettings | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'))
    return value && typeof value === 'object' ? (value as StoredWindowsDesktopSettings) : null
  } catch {
    return null
  }
}

/**
 * 有效管理员模式：设置文件里有 boolean 就用它；否则由当前任务 RunLevel 推导。
 * 任务定义是实际状态，设置是用户意图；缺失设置时不写文件（读路径无副作用）。
 */
export function resolveWindowsRunAsAdmin(
  settings: StoredWindowsDesktopSettings | null,
  task: WindowsRunLevelTask,
): boolean {
  if (typeof settings?.runAsAdmin === 'boolean') return settings.runAsAdmin
  return task.definition?.runLevel.toLowerCase() === 'highest'
}

/** 只在 daemon install 迁移或用户显式切换时调用；保留已有 keepAwake。 */
export async function writeWindowsRunAsAdmin(path: string, value: boolean): Promise<void> {
  const current = await readWindowsDesktopSettings(path)
  await writeWindowsDesktopSettings(path, { ...current, runAsAdmin: value })
}

export async function writeWindowsDesktopSettings(
  path: string,
  settings: StoredWindowsDesktopSettings,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
    await rm(path, { force: true })
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}
