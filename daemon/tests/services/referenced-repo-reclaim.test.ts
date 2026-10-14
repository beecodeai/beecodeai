/**
 * 引用库失权回收单元测试：只删 referenced-repos 下不在 keep 集的正整数 repoId 目录，
 * 保留在集内的目录、非数字目录与文件（best-effort，不误删）。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refrepo-reclaim-'))
  process.env.BEECODEAI_DIR = dir
})

afterEach(() => {
  delete process.env.BEECODEAI_DIR
  rmSync(dir, { recursive: true, force: true })
})

async function load() {
  const mod = await import('../../src/session-manager/session-composition')
  const paths = await import('../../src/services/task-paths')
  return { reconcile: mod.reconcileReferencedRepoDirs, ...paths }
}

describe('reconcileReferencedRepoDirs', () => {
  it('removes dirs not in keep set, keeps the rest, ignores non-numeric names and files', async () => {
    const { reconcile, taskReferencedReposDir, taskReferencedRepoDir } = await load()
    const taskId = 7
    mkdirSync(join(taskReferencedRepoDir(taskId, 11), 'nested'), { recursive: true })
    writeFileSync(join(taskReferencedRepoDir(taskId, 11), 'nested', 'f.txt'), 'x')
    mkdirSync(taskReferencedRepoDir(taskId, 22), { recursive: true })
    mkdirSync(join(taskReferencedReposDir(taskId), 'not-a-repo'), { recursive: true })
    writeFileSync(join(taskReferencedReposDir(taskId), '11.tmp'), 'tmp')

    reconcile(taskId, new Set([11]))

    expect(existsSync(taskReferencedRepoDir(taskId, 11))).toBe(true)
    expect(existsSync(join(taskReferencedRepoDir(taskId, 11), 'nested', 'f.txt'))).toBe(true)
    expect(existsSync(taskReferencedRepoDir(taskId, 22))).toBe(false)
    expect(existsSync(join(taskReferencedReposDir(taskId), 'not-a-repo'))).toBe(true)
    expect(existsSync(join(taskReferencedReposDir(taskId), '11.tmp'))).toBe(true)
  })

  it('is a no-op when the referenced-repos dir does not exist', async () => {
    const { reconcile } = await load()
    expect(() => reconcile(999, new Set())).not.toThrow()
  })
})
