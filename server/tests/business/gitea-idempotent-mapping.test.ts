import { describe, expect, it } from 'vitest'
import { attachRepoToTeam, GiteaRepoError, renameRepo, renameTeam } from '../../src/gitea-repo.js'
import { FakeGitea } from '../fixtures/fake-gitea.js'

const ORG = 'beecodeai'
const TOKEN = 'gitea-service-token-idempotent'

function makeCtx(fake: FakeGitea) {
  return {
    baseUrl: 'http://gitea.test',
    token: TOKEN,
    org: ORG,
    deadline: Date.now() + 5_000,
    fetchImpl: fake.fetch,
  }
}

describe('Gitea 并发/撞名错误映射（1.27.3 实测）', () => {
  it('团队改名撞名 500 + already exists 映射成 name_conflict，不是连接失败', async () => {
    const fake = new FakeGitea()
    const team = fake.createTeam('已存在团队')
    fake.overrides.push({
      method: 'PATCH',
      path: `/api/v1/teams/${team.id}`,
      status: 500,
      body: { message: 'team already exists' },
    })
    await expect(renameTeam(makeCtx(fake), team.id, '已存在团队')).rejects.toMatchObject({
      code: 'gitea_name_conflict',
    })
  })

  it('团队改名 500 且不是撞名时仍按不可达处理', async () => {
    const fake = new FakeGitea()
    const team = fake.createTeam('团队')
    fake.overrides.push({
      method: 'PATCH',
      path: `/api/v1/teams/${team.id}`,
      status: 500,
      body: { message: 'boom' },
    })
    await expect(renameTeam(makeCtx(fake), team.id, '新团队')).rejects.toMatchObject({
      code: 'gitea_unreachable',
    })
  })

  it('仓库改名 404 时按 id 重读当前名再改，不判仓库丢失', async () => {
    const fake = new FakeGitea()
    const repo = fake.createRepo('old-name')
    // 并发执行已经把远端改成了 third-name。
    repo.name = 'third-name'
    const renamed = await renameRepo(makeCtx(fake), 'old-name', 'target-name', repo.id)
    expect(renamed.name).toBe('target-name')
    expect(fake.repos.get(repo.id)?.name).toBe('target-name')
  })

  it('挂团队 404 时按 id 重读当前名重试，成功挂上', async () => {
    const fake = new FakeGitea()
    const repo = fake.createRepo('old-name')
    const team = fake.createTeam('团队')
    repo.name = 'third-name'
    await attachRepoToTeam(makeCtx(fake), team.id, 'old-name', repo.id)
    expect([...(fake.repoTeams.get(repo.id) ?? [])]).toContain(team.id)
  })

  it('挂团队 404 且按 id 也查不到时仍是仓库丢失', async () => {
    const fake = new FakeGitea()
    const team = fake.createTeam('团队')
    await expect(attachRepoToTeam(makeCtx(fake), team.id, 'gone', 12345)).rejects.toBeInstanceOf(
      GiteaRepoError,
    )
  })
})
