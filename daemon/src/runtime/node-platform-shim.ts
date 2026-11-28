import { existsSync } from 'node:fs'
import { posix } from 'node:path'

/**
 * 安装期 Node 平台伪装（Android）。
 *
 * 引擎发布的原生包只带 linux-arm64 变体，而 Android 上 `process.platform` 是 `android`，
 * npm 会跳过这些可选包、装完只剩报错 stub。`process.platform` 是 Node 编译期字符串，
 * syscall 层改不了，但它是 configurable 属性，所以安装期用 `NODE_OPTIONS=--require`
 * 注入运行时里的 shim 把 `platform`/`arch`/`report.libc` 改成 linux/arm64/glibc。
 *
 * 只给「安装那一次」的子进程用：运行期注入会让 Pi 这类 Node 引擎也自报 linux。
 */
export const NODE_PLATFORM_SHIM_RELATIVE_PATH = 'lib/bee-node-linux-shim.cjs'

export function nodePlatformShimPath(corePrefix: string): string {
  return posix.join(corePrefix, NODE_PLATFORM_SHIM_RELATIVE_PATH)
}

/** 核心运行时前缀：daemon 自己就在 `<prefix>/bin/bun` 下。 */
export function resolveCoreRuntimePrefix(
  env: Readonly<Record<string, string | undefined>> = process.env,
  execPath: string = process.execPath,
): string {
  const fromEnv = env.PREFIX
  if (fromEnv) return fromEnv
  return posix.dirname(posix.dirname(execPath))
}

export interface AndroidNodePlatformShimOptions {
  platform?: NodeJS.Platform
  corePrefix?: string
  fileExists?: (path: string) => boolean
}

/**
 * 给安装命令的 env 追加 `--require=<shim>`；非 Android 原样返回副本。
 *
 * 追加而不是覆盖：调用方环境里可能已经有别的 `--require`。
 * shim 缺失直接报错——安静跳过会装出空壳，失败原因反而更难查。
 */
export function withAndroidNodePlatformShim(
  env: Readonly<Record<string, string>>,
  options: AndroidNodePlatformShimOptions = {},
): Record<string, string> {
  const platform = options.platform ?? process.platform
  if (platform !== 'android') return { ...env }
  const shim = nodePlatformShimPath(options.corePrefix ?? resolveCoreRuntimePrefix())
  const fileExists = options.fileExists ?? existsSync
  if (!fileExists(shim)) {
    throw new Error(`运行时缺少安装期 Node 平台 shim（${shim}），请升级 App`)
  }
  const existing = env.NODE_OPTIONS?.trim()
  const option = `--require=${shim}`
  return { ...env, NODE_OPTIONS: existing ? `${existing} ${option}` : option }
}
