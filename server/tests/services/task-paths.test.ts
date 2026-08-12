/**
 * task-paths 单元测试
 *
 * 覆盖：
 * - 正向路径构造（taskRoot / taskWorkdir / taskSessionsDir / taskCredentialsDir / taskCredentialEnv）
 * - 安全闸门（非法 id 拒绝：空、含分隔符、含 . / .. 段）
 *
 * 所有路径基于 getBeecodeaiDir()；测试固定 BEECODEAI_ENV=v5 以获得稳定的 beecodeaiDir。
 */
import { beforeEach, describe, expect, it } from 'vitest'

async function load() {
  process.env.BEECODEAI_ENV = 'v4'
  const paths = await import('../../src/services/task-paths.js')
  const { getBeecodeaiDir } = await import('../../src/env-config.js')
  return { paths, dir: getBeecodeaiDir() }
}

describe('task-paths 正向构造', () => {
  beforeEach(() => {
    process.env.BEECODEAI_ENV = 'v4'
  })

  it('taskRoot 返回 tasks/{taskId}', async () => {
    const { paths, dir } = await load()
    expect(paths.taskRoot('t1')).toBe(`${dir}/tasks/t1`)
  })

  it('taskWorkdir 返回 tasks/{taskId}/workdirs/{agentId}（taskId 在前）', async () => {
    const { paths, dir } = await load()
    expect(paths.taskWorkdir('t1', 'a1')).toBe(`${dir}/tasks/t1/workdirs/a1`)
  })

  it('taskSessionsDir 返回 tasks/{taskId}/sessions', async () => {
    const { paths, dir } = await load()
    expect(paths.taskSessionsDir('t1')).toBe(`${dir}/tasks/t1/sessions`)
  })

  it('taskCredentialsDir 返回 tasks/{taskId}/credentials（连字符）', async () => {
    const { paths, dir } = await load()
    expect(paths.taskCredentialsDir('t1')).toBe(`${dir}/tasks/t1/credentials`)
  })

  it('taskCredentialEnv 返回 tasks/{taskId}/credentials/{id}.env', async () => {
    const { paths, dir } = await load()
    expect(paths.taskCredentialEnv('t1', 'ds1')).toBe(`${dir}/tasks/t1/credentials/ds1.env`)
  })

  it('taskCredentialDir 返回 tasks/{taskId}/credentials/{id}', async () => {
    const { paths, dir } = await load()
    expect(paths.taskCredentialDir('t1', 'ds1')).toBe(`${dir}/tasks/t1/credentials/ds1`)
  })

  it('taskCredentialFile 返回 tasks/{taskId}/credentials/{id}/{filename}', async () => {
    const { paths, dir } = await load()
    expect(paths.taskCredentialFile('t1', 'ds1', 'sa.json')).toBe(
      `${dir}/tasks/t1/credentials/ds1/sa.json`,
    )
  })

  it('taskReferencedReposDir 返回 tasks/{taskId}/referenced-repos', async () => {
    const { paths, dir } = await load()
    expect(paths.taskReferencedReposDir('t1')).toBe(`${dir}/tasks/t1/referenced-repos`)
  })

  it('taskReferencedRepoDir 返回 tasks/{taskId}/referenced-repos/{repoId}', async () => {
    const { paths, dir } = await load()
    expect(paths.taskReferencedRepoDir('t1', 'r1')).toBe(`${dir}/tasks/t1/referenced-repos/r1`)
  })
})

describe('task-paths 安全闸门（非法 id 抛错）', () => {
  const bad = ['', '.', '..', 'a/b', 'a\\b', '../evil', 'foo/..', './x']

  it('taskRoot 拒绝非法 taskId', async () => {
    const { paths } = await load()
    for (const id of bad) {
      expect(() => paths.taskRoot(id)).toThrow()
    }
  })

  it('taskWorkdir 拒绝非法 taskId 或 agentId', async () => {
    const { paths } = await load()
    for (const id of bad) {
      expect(() => paths.taskWorkdir(id, 'a1')).toThrow()
      expect(() => paths.taskWorkdir('t1', id)).toThrow()
    }
  })

  it('taskCredentialEnv 拒绝非法 id', async () => {
    const { paths } = await load()
    for (const id of bad) {
      expect(() => paths.taskCredentialEnv(id, 'ds1')).toThrow()
      expect(() => paths.taskCredentialEnv('t1', id)).toThrow()
    }
  })

  it('taskCredentialDir 拒绝非法 id', async () => {
    const { paths } = await load()
    for (const id of bad) {
      expect(() => paths.taskCredentialDir(id, 'ds1')).toThrow()
      expect(() => paths.taskCredentialDir('t1', id)).toThrow()
    }
  })

  it('taskReferencedReposDir 拒绝非法 taskId', async () => {
    const { paths } = await load()
    for (const id of bad) {
      expect(() => paths.taskReferencedReposDir(id)).toThrow()
    }
  })

  it('taskReferencedRepoDir 拒绝非法 id', async () => {
    const { paths } = await load()
    for (const id of bad) {
      expect(() => paths.taskReferencedRepoDir(id, 'r1')).toThrow()
      expect(() => paths.taskReferencedRepoDir('t1', id)).toThrow()
    }
  })

  it('合法 id 不抛错', async () => {
    const { paths } = await load()
    expect(() => paths.taskWorkdir('beecodeai-daemon_206', 'dsv4pro')).not.toThrow()
  })
})
