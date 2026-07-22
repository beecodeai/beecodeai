/**
 * verify-codex-attach — 验证 codex app-server attachPid 到 cgroup 的实际效果
 *
 * 测试：
 * 1. spawn codex → 检查初始 cgroup 位置
 * 2. attachPid → 检查进程是否真的移到了目标 cgroup
 * 3. 验证 cgroup.procs 文件内容
 * 4. 测试 close 后进程是否完全退出（无泄漏）
 */

import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function readProcCgroup(pid: number): string {
  try {
    const content = readFileSync(`/proc/${pid}/cgroup`, 'utf-8').trim()
    const match = content.match(/^0::(.+)$/m)
    return match ? match[1] : content.split('\n')[0] || 'unknown'
  } catch {
    return 'N/A'
  }
}

function readCgroupProcs(cgroupPath: string): number[] {
  try {
    return readFileSync(join(cgroupPath, 'cgroup.procs'), 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(Number)
  } catch {
    return []
  }
}

function procExists(pid: number): boolean {
  try {
    readFileSync(`/proc/${pid}/status`, 'utf-8')
    return true
  } catch {
    return false
  }
}

async function main() {
  console.log('=== verify-codex-attach: 验证 attachPid 实际效果 ===\n')

  const testDir = mkdtempSync(join(tmpdir(), 'codex-attach-test-'))
  const delegatedRoot = '/sys/fs/cgroup/system.slice/beecodeai-daemon-v5.service'
  const testCgroupName = `test-codex-attach-${Date.now()}`
  const testCgroupPath = join(delegatedRoot, testCgroupName)

  try {
    // 检查是否有 subtree control 权限
    try {
      writeFileSync(join(delegatedRoot, 'cgroup.subtree_control'), '')
      console.log(`delegated root writable: ✓ (${delegatedRoot})`)
    } catch {
      console.log(`delegated root writable: ✗ — 无 cgroup 写权限，跳过 attach 测试`)
      return
    }

    // 创建 test cgroup
    const available = readFileSync(join(delegatedRoot, 'cgroup.controllers'), 'utf-8')
    const controllers = ['cpu', 'io', 'memory', 'pids']
      .filter((c) => available.includes(c))
      .map((c) => `+${c}`)
      .join(' ')
    if (controllers) {
      writeFileSync(join(delegatedRoot, 'cgroup.subtree_control'), controllers)
    }

    mkdirSync(testCgroupPath)
    console.log(`test cgroup created: ${testCgroupPath}`)

    // Spawn codex
    const { createClient } = await import('codex-app-server-client')

    const startTime = Date.now()
    const client = await createClient({
      clientInfo: { name: 'verify-codex-attach', version: '1.0.0' },
      cwd: testDir,
      env: {
        ...(process.env as Record<string, string>),
        CODEX_API_KEY: 'test-fake-key',
      },
      args: ['app-server', '--listen', 'stdio://'],
    })
    const initMs = Date.now() - startTime

    const pid = client.process.pid as number

    // ── 验证点 1: attach 前 cgroup ──
    const cgroupBefore = readProcCgroup(pid)
    console.log(`\n--- spawn 后（attach 前）---`)
    console.log(`  init: ${initMs}ms, pid=${pid}`)
    console.log(`  cgroup (before): ${cgroupBefore}`)

    const beforeProcs = readCgroupProcs(testCgroupPath)
    console.log(`  test cgroup procs (before): [${beforeProcs.join(', ')}]`)

    // ── 验证点 2: attach ──
    writeFileSync(join(testCgroupPath, 'cgroup.procs'), String(pid))
    console.log(`\n--- attachPid 后 ---`)

    // 小 delay 让内核生效
    await new Promise((r) => setTimeout(r, 100))

    const cgroupAfter = readProcCgroup(pid)
    console.log(`  cgroup (after): ${cgroupAfter}`)

    const afterProcs = readCgroupProcs(testCgroupPath)
    console.log(`  test cgroup procs (after): [${afterProcs.join(', ')}]`)

    const attached = cgroupAfter.includes(testCgroupName) && afterProcs.includes(pid)
    console.log(`\n  attach 结果: ${attached ? '✓ 成功' : '✗ 失败'}`)

    // ── 验证点 3: 写 daemon cgroup.procs 是否能移回（验证 cgroup v2 迁移规则）──
    console.log(`\n--- 验证 cgroup v2 迁移规则 ---`)
    try {
      writeFileSync(join(delegatedRoot, 'cgroup.procs'), String(pid))
      await new Promise((r) => setTimeout(r, 100))
      const cgroupMovedUp = readProcCgroup(pid)
      console.log(`  cgroup (after move up): ${cgroupMovedUp}`)
      const movedUp = !cgroupMovedUp.includes(testCgroupName)
      console.log(`  可移回父 cgroup: ${movedUp ? '✓ 是（进程可被移回）' : '✗ 否（安全防护）'}`)
      // 移回 test cgroup
      writeFileSync(join(testCgroupPath, 'cgroup.procs'), String(pid))
      await new Promise((r) => setTimeout(r, 100))
      console.log(`  cgroup (re-attached): ${readProcCgroup(pid)}`)
    } catch (err) {
      console.log(`  移回失败: ${err}`)
    }

    // ── 验证点 4: close 后进程是否完全退出 ──
    console.log(`\n--- close 验证 ---`)
    console.log(`  process exists before close: ${procExists(pid)}`)
    const closeStart = Date.now()
    await client.close()
    const closeMs = Date.now() - closeStart
    console.log(`  close: ${closeMs}ms`)

    // 等待进程完全退出
    for (let i = 0; i < 30; i++) {
      if (!procExists(pid)) break
      await new Promise((r) => setTimeout(r, 100))
    }
    const stillExists = procExists(pid)
    console.log(`  process exists after close: ${stillExists}`)
    console.log(`  泄漏: ${stillExists ? '✗ 有泄漏！' : '✓ 无泄漏'}`)

    // ── 清理 ──
    try {
      rmdirSync(testCgroupPath)
      console.log(`  test cgroup cleaned: ✓`)
    } catch (e) {
      console.log(`  test cgroup cleanup failed: ${e}`)
    }
  } finally {
    try {
      rmSync(testDir, { recursive: true, force: true })
    } catch {
      /* best-effort cleanup */
    }
  }
}

main().catch((err) => {
  console.error('Script failed:', err)
  process.exit(2)
})
