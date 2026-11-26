import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { CanonicalComputerPlatform } from './computer-platform.js'
import {
  type DaemonInstallPlan,
  readDaemonArtifactMetadata,
  resolveDaemonInstallPlan,
} from './daemon-artifacts.js'

/**
 * 接入器自动升级：目录与轮次策略。
 *
 * 设计要点（提案 45194）：
 * - 目标版本 = 本服务镜像自带的 build。启动时按 `<artifactsRoot>/<buildId>/metadata.json` 读一次并缓存；
 *   镜像内只有一个 build、目录启动后不变，热路径不扫目录。
 * - 没有清单（`--without-artifacts` 开发包）或没有 buildId → 不做自动升级。
 * - 轮次按「距服务启动的时间」算：第 1 轮 10 分钟只升空闲机器，之后每轮窗口翻倍（20/40/…），封顶 24 小时。
 * - 每个轮次最多自动尝试一次（`daemonUpgradeAttemptedAt`）；失败后到下一个轮次起点才重试。
 */

export const FIRST_ROUND_MS = 10 * 60_000
export const MAX_ROUND_WINDOW_MS = 24 * 60 * 60_000
/** 并发软上限：多台机器同时准入时允许多放几台，不做严格锁。 */
export const UPGRADE_CONCURRENCY_LIMIT = 2
/** 在途判定：有目标、状态 installing、这段窗口内 sync 过。慢速公网单台下载可能十几分钟。 */
export const INFLIGHT_STALE_MS = 60 * 60_000

export interface UpgradeRound {
  round: number
  roundStart: number
}

/** 第 `round` 轮的窗口长度（从 1 开始计数时第 0 轮 10 分钟，之后翻倍，封顶 24 小时）。 */
export function roundWindowMs(round: number): number {
  let window = FIRST_ROUND_MS
  for (let index = 0; index < round; index += 1) {
    if (window >= MAX_ROUND_WINDOW_MS) return MAX_ROUND_WINDOW_MS
    window *= 2
  }
  return Math.min(window, MAX_ROUND_WINDOW_MS)
}

/**
 * 按服务启动时间与当前时间定位轮次。窗口在 24 小时后不再翻倍，改为每 24 小时一轮继续推进——
 * 否则启动 58 天后 roundStart 会停住，`attemptedAt >= roundStart` 恒真，自动升级永久停摆。
 */
export function resolveUpgradeRound(startedAt: number, now: number): UpgradeRound {
  let roundStart = startedAt
  let round = 0
  let window = FIRST_ROUND_MS
  while (true) {
    if (now < roundStart + window) return { round, roundStart }
    roundStart += window
    round += 1
    // 封顶之后剩下的时间按 24 小时整轮推进，轮次继续增长。
    if (window >= MAX_ROUND_WINDOW_MS) {
      const skipped = Math.floor((now - roundStart) / MAX_ROUND_WINDOW_MS)
      round += skipped
      roundStart += skipped * MAX_ROUND_WINDOW_MS
      return { round, roundStart }
    }
    window = Math.min(window * 2, MAX_ROUND_WINDOW_MS)
  }
}

export type DaemonUpgradeSkipReason =
  | 'no-target'
  | 'never-installed'
  | 'up-to-date'
  | 'not-due'
  | 'busy-first-round'
  | 'inflight-full'
  | 'artifact-unavailable'

export type DaemonUpgradeDecision =
  | { action: 'install'; buildId: string }
  | { action: 'none'; reason: DaemonUpgradeSkipReason }

export interface DaemonUpgradeInput {
  /** 服务镜像自带的 build，即「服务器同版本」。 */
  latestBuildId: string | null
  installedBuildId: string | null
  /** 这台机器上是否还有在跑的会话（preparing / turn_running / background_running）。 */
  busy: boolean
  /** 当前在途（有目标、installing、窗口内 sync 过）的台数。 */
  inflight: number
  /** 制品是否可服务：本地文件、缓存或云端基址任一可用。 */
  artifactServable: boolean
  /** 上一次自动或手动下发安装计划的时间（`daemonUpgradeAttemptedAt`）。 */
  attemptedAt: number | null
  now: number
  startedAt: number
  concurrencyLimit?: number
}

/**
 * 便宜的前置判断：不查会话、不 COUNT、不碰文件。命中即返回 none，避免为无望的机器做后续查询。
 * 调用方先跑它；只有 continue 才去查「忙/在途/制品」。
 */
export function precheckDaemonUpgrade(input: {
  latestBuildId: string | null
  installedBuildId: string | null
  attemptedAt: number | null
  now: number
  startedAt: number
}): { action: 'continue'; round: number } | { action: 'none'; reason: DaemonUpgradeSkipReason } {
  if (input.latestBuildId === null) return { action: 'none', reason: 'no-target' }
  if (input.installedBuildId === null) return { action: 'none', reason: 'never-installed' }
  if (input.installedBuildId === input.latestBuildId)
    return { action: 'none', reason: 'up-to-date' }
  const { round, roundStart } = resolveUpgradeRound(input.startedAt, input.now)
  // 每个轮次最多自动尝试一次：本轮起点之前尝试过，就等下一轮。
  if (input.attemptedAt !== null && input.attemptedAt >= roundStart)
    return { action: 'none', reason: 'not-due' }
  return { action: 'continue', round }
}

/**
 * 是否给这台机器自动下发安装计划。顺序即优先级：便宜的判断在前，命中即返回。
 * 注意：调用方只在「没有待装目标」时进入这里（有待装目标走既有分支）。
 */
export function decideDaemonUpgrade(input: DaemonUpgradeInput): DaemonUpgradeDecision {
  const latestBuildId = input.latestBuildId
  if (latestBuildId === null) return { action: 'none', reason: 'no-target' }
  if (input.installedBuildId === null) return { action: 'none', reason: 'never-installed' }
  if (input.installedBuildId === latestBuildId) return { action: 'none', reason: 'up-to-date' }

  const { round, roundStart } = resolveUpgradeRound(input.startedAt, input.now)
  // 每个轮次最多自动尝试一次：本轮起点之前尝试过，就等下一轮。
  if (input.attemptedAt !== null && input.attemptedAt >= roundStart)
    return { action: 'none', reason: 'not-due' }
  // 第 1 轮（全局前 10 分钟）只升空闲机器；第 2 轮起不再区分。
  if (round === 0 && input.busy) return { action: 'none', reason: 'busy-first-round' }
  const limit = input.concurrencyLimit ?? UPGRADE_CONCURRENCY_LIMIT
  if (input.inflight >= limit) return { action: 'none', reason: 'inflight-full' }
  // 制品拿不到就不写目标：避免必然失败的升级和页面上的失败记录。
  if (!input.artifactServable) return { action: 'none', reason: 'artifact-unavailable' }
  return { action: 'install', buildId: latestBuildId }
}

export interface DaemonUpgradeCatalog {
  readonly buildId: string
  readonly artifactsRoot: string
  /** 按平台/架构解析安装计划；镜像里没有该平台制品时返回 null。 */
  plan(platform: CanonicalComputerPlatform | null, arch: string | null): DaemonInstallPlan | null
}

/**
 * 启动时加载清单并缓存。清单缺失/非法、或没有 buildId 时返回 null（不做自动升级）。
 * buildId 必须来自 `server/src/build-id.ts` 的统一读取，不要在这里回退扫目录。
 */
export function loadDaemonUpgradeCatalog(input: {
  artifactsRoot: string
  buildId: string | undefined
}): DaemonUpgradeCatalog | null {
  if (!input.buildId) return null
  const metadata = readDaemonArtifactMetadata(input.artifactsRoot, input.buildId)
  if (metadata === null) return null
  const plans = new Map<string, DaemonInstallPlan | null>()
  return {
    buildId: input.buildId,
    artifactsRoot: input.artifactsRoot,
    plan(platform, arch) {
      const key = `${platform ?? ''}|${arch ?? ''}`
      const cached = plans.get(key)
      if (cached !== undefined) return cached
      const plan = resolveDaemonInstallPlan(input.artifactsRoot, input.buildId!, platform, arch)
      plans.set(key, plan)
      return plan
    },
  }
}

/** 制品文件是否已经在本地制品目录或缓存目录里。 */
export function hasDaemonArtifactFile(input: {
  artifactsRoot: string
  cacheRoot: string | null
  buildId: string
  file: string
}): boolean {
  if (existsSync(join(input.artifactsRoot, input.buildId, input.file))) return true
  if (input.cacheRoot === null) return false
  return existsSync(join(input.cacheRoot, input.buildId, input.file))
}
