/**
 * task-paths 单元测试
 *
 * 覆盖数字 Task ID 的路径构造，以及 Task/Agent/Credential/Repo ID 的输入校验。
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

  it('uses the numeric Task ID as the task directory', async () => {
    const { paths, dir } = await load()
    expect(paths.taskRoot(1013)).toBe(`${dir}/tasks/1013`)
    expect(paths.taskWorkdir(1013, 11)).toBe(`${dir}/tasks/1013/workdirs/11`)
    expect(paths.taskSessionsDir(1013)).toBe(`${dir}/tasks/1013/sessions`)
    expect(paths.taskCredentialsDir(1013)).toBe(`${dir}/tasks/1013/credentials`)
    expect(paths.taskCredentialEnv(1013, 21)).toBe(`${dir}/tasks/1013/credentials/21.env`)
    expect(paths.taskCredentialDir(1013, 21)).toBe(`${dir}/tasks/1013/credentials/21`)
    expect(paths.taskCredentialFile(1013, 21, 'sa.json')).toBe(
      `${dir}/tasks/1013/credentials/21/sa.json`,
    )
    expect(paths.taskReferencedReposDir(1013)).toBe(`${dir}/tasks/1013/referenced-repos`)
    expect(paths.taskReferencedRepoDir(1013, 31)).toBe(`${dir}/tasks/1013/referenced-repos/31`)
  })
})

describe('task-paths input validation', () => {
  const badTaskIds = [0, -1, 1.2, Number.NaN]
  const badEntityIds = [0, -1, 1.2, Number.NaN]

  it('rejects invalid Task IDs', async () => {
    const { paths } = await load()
    for (const id of badTaskIds) {
      expect(() => paths.taskRoot(id)).toThrow()
      expect(() => paths.taskWorkdir(id, 'a1')).toThrow()
      expect(() => paths.taskCredentialEnv(id, 'ds1')).toThrow()
      expect(() => paths.taskReferencedReposDir(id)).toThrow()
    }
  })

  it('rejects invalid entity IDs', async () => {
    const { paths } = await load()
    for (const id of badEntityIds) {
      expect(() => paths.taskWorkdir(1013, id)).toThrow()
      expect(() => paths.taskCredentialEnv(1013, id)).toThrow()
      expect(() => paths.taskCredentialDir(1013, id)).toThrow()
      expect(() => paths.taskReferencedRepoDir(1013, id)).toThrow()
    }
  })
})
