/**
 * 引擎"装了没"的判定 —— 只查文件系统，不执行进程、不联网。
 *
 * status 视图的可用性语义是"装得上就算可用"：装好就能在智能体里选，
 * 真正能不能跑由自检（self-test）与会话报错暴露。
 *
 * 判定基准是 worker 启动用的同一份 PATH（登录环境），避免"页面说可用、
 * 会话起不来"这种两边不一致。
 */
import which from 'which'
import { resolveDesktopDeepSeekHarness } from './deepseekharness/version'
import { MANAGED_RUNTIME_MANIFEST, type ManagedRuntimeType } from './managed-runtime-manifest'
import { isOpenCodeVersionSupported, resolveDesktopOpenCodeProduct } from './opencode/product'

export interface PresenceLookup {
  /** 登录环境合并产品目录后的 PATH */
  searchPath: string
  platform?: NodeJS.Platform
  arch?: string
  localAppData?: string
}

/** 引擎是否已安装。找不到可执行文件（或桌面版）即视为未安装。 */
export function isRuntimeInstalled(type: ManagedRuntimeType, lookup: PresenceLookup): boolean {
  const platform = lookup.platform ?? process.platform
  if (type === 'deepseekharness') return isDeepSeekHarnessInstalled(lookup, platform)
  if (type === 'opencode') return isOpenCodeInstalled(lookup, platform)
  return findExecutable(MANAGED_RUNTIME_MANIFEST[type].command, lookup.searchPath) !== undefined
}

/**
 * OpenCode 的桌面版内置 CLI 不在 PATH；PATH 上的 `opencode` 在 Linux 桌面 deb 里
 * 还可能是 GUI 主程序（`opencode-rune`）。presence 只做同步文件系统判断：
 * - 桌面版内置 CLI 存在且版本文件显示 v2+ → 已安装；
 * - 否则退回 PATH 查找；是否是 GUI 由版本探测/会话启动拦截，避免在这里起进程。
 */
function isOpenCodeInstalled(lookup: PresenceLookup, platform: NodeJS.Platform): boolean {
  const desktop = resolveDesktopOpenCodeProduct({
    platform,
    ...(lookup.arch === undefined ? {} : { arch: lookup.arch }),
    ...(lookup.localAppData === undefined ? {} : { localAppData: lookup.localAppData }),
  })
  if (desktop && isOpenCodeVersionSupported(desktop.version)) return true
  return findExecutable(MANAGED_RUNTIME_MANIFEST.opencode.command, lookup.searchPath) !== undefined
}

/**
 * DeepSeek Harness 不能套用通用的 PATH 查找：
 * - Windows 只认官方桌面版（npm shim 存在也启动不了，见 version.ts 的启动分支）；
 * - macOS 允许桌面版与 npm 并存，任一存在即可；
 * - Linux 只有 npm 安装。
 */
function isDeepSeekHarnessInstalled(lookup: PresenceLookup, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') {
    return (
      resolveDesktopDeepSeekHarness({
        platform,
        ...(lookup.arch === undefined ? {} : { arch: lookup.arch }),
        ...(lookup.localAppData === undefined ? {} : { localAppData: lookup.localAppData }),
      }) !== undefined
    )
  }
  if (platform === 'darwin') {
    const desktop = resolveDesktopDeepSeekHarness({
      platform,
      ...(lookup.arch === undefined ? {} : { arch: lookup.arch }),
    })
    if (desktop) return true
  }
  return findExecutable('dsh', lookup.searchPath) !== undefined
}

/** 纯文件系统查找：which 按 PATH + PATHEXT 扫目录，不起子进程。 */
function findExecutable(command: string, searchPath: string): string | undefined {
  // 空 PATH 会让 which 退化到当前目录查找，这里直接视为找不到
  if (!searchPath.trim()) return undefined
  try {
    return which.sync(command, { path: searchPath, nothrow: true }) ?? undefined
  } catch {
    return undefined
  }
}
