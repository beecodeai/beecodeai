import { describe, expect, it } from 'vitest'
import {
  decideDaemonUpgrade,
  FIRST_ROUND_MS,
  MAX_ROUND_WINDOW_MS,
  precheckDaemonUpgrade,
  resolveUpgradeRound,
} from '../../src/daemon-upgrade.js'

const START = 1_000_000

describe('resolveUpgradeRound', () => {
  it('第 1 轮是启动后的前 10 分钟', () => {
    expect(resolveUpgradeRound(START, START)).toEqual({ round: 0, roundStart: START })
    expect(resolveUpgradeRound(START, START + FIRST_ROUND_MS - 1)).toEqual({
      round: 0,
      roundStart: START,
    })
  })

  it('之后每轮窗口翻倍：20、40、80 分钟', () => {
    const second = resolveUpgradeRound(START, START + FIRST_ROUND_MS)
    expect(second).toEqual({ round: 1, roundStart: START + FIRST_ROUND_MS })
    const thirdStart = START + FIRST_ROUND_MS + 20 * 60_000
    expect(resolveUpgradeRound(START, thirdStart)).toEqual({ round: 2, roundStart: thirdStart })
    const fourthStart = thirdStart + 40 * 60_000
    expect(resolveUpgradeRound(START, fourthStart)).toEqual({ round: 3, roundStart: fourthStart })
  })

  it('窗口按 10/20/40/80 分钟翻倍，24 小时后封顶', () => {
    const minute = 60_000
    const boundaries = [0, 10, 30, 70, 150, 310]
    for (let index = 0; index < boundaries.length; index += 1) {
      const { round, roundStart } = resolveUpgradeRound(
        START,
        START + boundaries[index]! * minute,
      )
      expect(round).toBe(index)
      expect(roundStart).toBe(START + boundaries[index]! * minute)
    }
    // 封顶之后每 24 小时一轮，窗口不会继续翻倍。
    const capped = resolveUpgradeRound(START, START + 100 * 24 * 60 * minute)
    expect(100 * 24 * 60 * minute - (capped.roundStart - START)).toBeGreaterThanOrEqual(0)
    expect(
      resolveUpgradeRound(START, capped.roundStart + MAX_ROUND_WINDOW_MS).round,
    ).toBe(capped.round + 1)
  })

  it('很久之后仍然每天一个轮次，不会无限增长', () => {
    const day = 24 * 60 * 60_000
    const now = START + 10 * day
    const { round, roundStart } = resolveUpgradeRound(START, now)
    expect(round).toBeGreaterThan(4)
    expect(roundStart).toBeLessThanOrEqual(now)
    expect(now - roundStart).toBeLessThan(MAX_ROUND_WINDOW_MS)
  })

  it('启动 100 天后仍然每 24 小时前进一轮，不会停在旧轮次起点', () => {
    const day = 24 * 60 * 60_000
    for (const days of [60, 100, 400]) {
      const now = START + days * day
      const { roundStart } = resolveUpgradeRound(START, now)
      expect(now - roundStart).toBeLessThan(MAX_ROUND_WINDOW_MS)
      // 昨天的尝试早于今天这一轮的起点，应该允许再次下发（冻结 roundStart 时这里会失败）。
      expect(
        precheckDaemonUpgrade({
          latestBuildId: 'b',
          installedBuildId: 'a',
          attemptedAt: now - 25 * 60 * 60_000,
          now,
          startedAt: START,
        }),
      ).toEqual({ action: 'continue', round: expect.any(Number) })
    }
  })

  it('封顶后相邻两天是不同轮次（round 继续增长）', () => {
    const day = 24 * 60 * 60_000
    const first = resolveUpgradeRound(START, START + 100 * day)
    const second = resolveUpgradeRound(START, START + 101 * day)
    expect(second.round).toBeGreaterThan(first.round)
    expect(second.roundStart - first.roundStart).toBe(MAX_ROUND_WINDOW_MS)
  })
})

describe('precheckDaemonUpgrade', () => {
  const base = {
    latestBuildId: 'b',
    installedBuildId: 'a',
    attemptedAt: null,
    now: START,
    startedAt: START,
  }

  it('没有目标版本 / 从未安装 / 已是最新都直接跳过', () => {
    expect(precheckDaemonUpgrade({ ...base, latestBuildId: null })).toEqual({
      action: 'none',
      reason: 'no-target',
    })
    expect(precheckDaemonUpgrade({ ...base, installedBuildId: null })).toEqual({
      action: 'none',
      reason: 'never-installed',
    })
    expect(precheckDaemonUpgrade({ ...base, installedBuildId: 'b' })).toEqual({
      action: 'none',
      reason: 'up-to-date',
    })
  })

  it('本轮尝试过就等下一轮', () => {
    expect(
      precheckDaemonUpgrade({ ...base, now: START + 60_000, attemptedAt: START + 1_000 }),
    ).toEqual({ action: 'none', reason: 'not-due' })
    expect(precheckDaemonUpgrade({ ...base, now: START + 60_000, attemptedAt: START - 1 })).toEqual(
      { action: 'continue', round: 0 },
    )
  })
})

describe('decideDaemonUpgrade', () => {
  const base = {
    latestBuildId: 'b',
    installedBuildId: 'a',
    busy: false,
    inflight: 0,
    artifactServable: true,
    attemptedAt: null,
    now: START,
    startedAt: START,
  }

  it('第 1 轮只升空闲机器', () => {
    expect(decideDaemonUpgrade({ ...base, busy: true })).toEqual({
      action: 'none',
      reason: 'busy-first-round',
    })
  })

  it('第 2 轮起不管忙不忙都强制升级', () => {
    expect(decideDaemonUpgrade({ ...base, busy: true, now: START + FIRST_ROUND_MS })).toEqual({
      action: 'install',
      buildId: 'b',
    })
  })

  it('在途到了软上限就不下发', () => {
    expect(decideDaemonUpgrade({ ...base, inflight: 2 })).toEqual({
      action: 'none',
      reason: 'inflight-full',
    })
    expect(decideDaemonUpgrade({ ...base, inflight: 1 })).toEqual({
      action: 'install',
      buildId: 'b',
    })
  })

  it('制品拿不到就不写目标（避免必然失败）', () => {
    expect(decideDaemonUpgrade({ ...base, artifactServable: false })).toEqual({
      action: 'none',
      reason: 'artifact-unavailable',
    })
  })
})
