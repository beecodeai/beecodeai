import { anchorComputer, expect, humanEmail, rpc, runPrefix, serverUrl, test } from './fixtures'

interface UserWire {
  id: number
  email: string
  displayName: string
  status: string
}

interface RepoWire {
  id: number
  name: string
}

interface RepoListRow {
  id: number
  humanMemberCount: number
  agentCount: number
}

async function currentUser(request: Parameters<typeof rpc>[0]): Promise<UserWire> {
  const result = await rpc<{ items: UserWire[] }>(request, 'user/list', { limit: 100 })
  const user = result.items.find((item) => item.email === humanEmail)
  expect(user, 'current human must be present in user/list').toBeTruthy()
  return user!
}

const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u

test('Repo members UI reads and mutates via the real Server', async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(90_000)
  await page.setViewportSize({ width: 390, height: 844 })
  const computer = await anchorComputer(request)
  const user = await currentUser(request)
  const repo = await rpc<RepoWire>(request, 'repo/create', {
    name: `${runPrefix} Members Repo`,
    repoType: 'empty',
  })
  const agent = await rpc<{ id: number; name: string }>(request, 'agent/create', {
    name: `${runPrefix} Members Agent`,
    computerId: computer.id,
    runtimeType: 'claude',
  })

  await page.goto('/repos')
  const membersButton = page.getByRole('button', { name: `管理成员 ${repo.name}` })
  await expect(membersButton).toBeVisible()

  // 加载中：延迟首个 repo/get，截图骨架
  await page.route(
    `${serverUrl}/api/repo/get`,
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 800))
      await route.continue()
    },
    { times: 1 },
  )
  await membersButton.click()
  await expect(page).toHaveURL(new RegExp(`/repos/${repo.id}/members$`))
  await expect(page.locator('.animate-pulse').first()).toBeVisible()
  await testInfo.attach('repo-members-loading', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })

  await expect(page.getByText(`代码库：${repo.name}`)).toBeVisible()
  await expect(page.getByText('成员与 Agent 的权限、可见性将在后续版本生效。')).toBeVisible()

  // 空态（负责人已由创建者派生）
  await expect(page.getByText('成员（0）')).toBeVisible()
  await expect(page.getByText('暂未添加成员')).toBeVisible()
  await expect(page.getByText('Agent（0）')).toBeVisible()
  await expect(page.getByText('暂未添加 Agent')).toBeVisible()
  // 桌面端布局在手机视口下仍挂载隐藏的「我的」中列（含当前用户邮箱），
  // 这里按可见性过滤，避免命中隐藏节点。
  await expect(page.getByText(user.email).filter({ visible: true }).first()).toBeVisible()
  await testInfo.attach('repo-members-empty', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })

  // 添加成员：添加 sheet → 成员多选 sheet
  await page.getByRole('button', { name: '添加成员或 Agent' }).click()
  const addDialog = page.getByRole('dialog', { name: '添加', exact: true })
  await expect(addDialog.getByRole('button', { name: '添加成员' })).toBeVisible()
  await testInfo.attach('repo-members-add-sheet', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })
  await addDialog.getByRole('button', { name: '添加成员' }).click()
  const memberDialog = page.getByRole('dialog', { name: '添加成员', exact: true })
  await expect(memberDialog).toBeVisible()
  await testInfo.attach('repo-members-member-sheet', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })
  await memberDialog.getByRole('button', { name: user.displayName }).click()
  await expect(memberDialog.getByRole('button', { name: '确认添加（1）' })).toBeEnabled()
  await memberDialog.getByRole('button', { name: '确认添加（1）' }).click()
  await expect(page.getByText('成员（1）')).toBeVisible()

  // 添加 Agent
  await page.getByRole('button', { name: '添加成员或 Agent' }).click()
  await page
    .getByRole('dialog', { name: '添加', exact: true })
    .getByRole('button', { name: '添加 Agent' })
    .click()
  const agentDialog = page.getByRole('dialog', { name: '添加 Agent', exact: true })
  await expect(agentDialog).toBeVisible()
  await testInfo.attach('repo-members-agent-sheet', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })
  await agentDialog.getByRole('button', { name: agent.name }).click()
  await expect(page.getByText('Agent（1）')).toBeVisible()
  await expect(page.getByText('可用', { exact: true })).toBeVisible()

  // 负责人 sheet
  await page.getByRole('button', { name: '更换' }).click()
  const ownerDialog = page.getByRole('dialog', { name: '选择负责人', exact: true })
  await expect(
    ownerDialog.getByText('负责人只是一个标记，不参与权限；更换负责人不影响成员。'),
  ).toBeVisible()
  await testInfo.attach('repo-members-owner-sheet', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })
  await page.mouse.click(10, 10)
  await expect(ownerDialog).toBeHidden()

  await testInfo.attach('repo-members-normal', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })

  // 计数与 repo/list 同口径
  const list = await rpc<{ items: RepoListRow[] }>(request, 'repo/list')
  expect(list.items.find((item) => item.id === repo.id)).toMatchObject({
    humanMemberCount: 1,
    agentCount: 1,
  })

  // 界面不暴露 agentIds、无 emoji
  const bodyText = await page.locator('body').innerText()
  expect(bodyText).not.toContain('agentIds')
  expect(bodyText).not.toMatch(EMOJI)

  // 移除成员：确认 sheet + 移除中
  await page.route(
    `${serverUrl}/api/repo/removeMember`,
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 700))
      await route.continue()
    },
    { times: 1 },
  )
  await page.getByRole('button', { name: '移除', exact: true }).first().click()
  const removeDialog = page.getByRole('dialog', { name: user.displayName, exact: true })
  await expect(
    removeDialog.getByText('移除只删除代码库成员关系，不影响账号与 Agent 本身。'),
  ).toBeVisible()
  await testInfo.attach('repo-members-remove-sheet', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })
  await removeDialog.getByRole('button', { name: '移除', exact: true }).click()
  await expect(page.getByText('移除中…').first()).toBeVisible()
  await testInfo.attach('repo-members-removing', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })
  await expect(page.getByText('成员（0）')).toBeVisible()
  await expect(page.getByText('暂未添加成员')).toBeVisible()

  // 移除 Agent
  await page.getByRole('button', { name: '移除', exact: true }).first().click()
  const removeAgentDialog = page.getByRole('dialog', { name: agent.name, exact: true })
  await removeAgentDialog.getByRole('button', { name: '移除', exact: true }).click()
  await expect(page.getByText('Agent（0）')).toBeVisible()

  await rpc(request, 'repo/delete', { id: repo.id })
  await rpc(request, 'agent/delete', { id: agent.id })
})

test('Repo members marks bad references and surfaces duplicate conflict', async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(90_000)
  await page.setViewportSize({ width: 390, height: 844 })
  const computer = await anchorComputer(request)
  const user = await currentUser(request)
  const repo = await rpc<RepoWire>(request, 'repo/create', {
    name: `${runPrefix} Bad Ref Repo`,
    repoType: 'empty',
  })
  const agent = await rpc<{ id: number; name: string }>(request, 'agent/create', {
    name: `${runPrefix} Bad Ref Agent`,
    computerId: computer.id,
    runtimeType: 'claude',
  })
  await rpc(request, 'repo/addAgent', { repoId: repo.id, agentId: agent.id })
  await rpc(request, 'agent/delete', { id: agent.id })

  await page.goto(`/repos/${repo.id}/members`)
  await expect(page.getByText(`代码库：${repo.name}`)).toBeVisible()
  await expect(page.getByText('Agent（0）')).toBeVisible()
  await expect(page.getByText('暂无可用 Agent')).toBeVisible()
  await expect(page.getByText('已失效（1）')).toBeVisible()
  await expect(page.getByText('电脑不可用', { exact: true })).toBeVisible()
  await testInfo.attach('repo-members-bad-ref', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })

  const list = await rpc<{ items: RepoListRow[] }>(request, 'repo/list')
  expect(list.items.find((item) => item.id === repo.id)).toMatchObject({
    humanMemberCount: 0,
    agentCount: 0,
  })

  // 重复冲突：先打开候选面板，再绕过 UI 预置成员，最后走 UI 添加
  await page.getByRole('button', { name: '添加成员或 Agent' }).click()
  await page
    .getByRole('dialog', { name: '添加', exact: true })
    .getByRole('button', { name: '添加成员' })
    .click()
  const memberDialog = page.getByRole('dialog', { name: '添加成员', exact: true })
  await rpc(request, 'repo/addMember', { repoId: repo.id, userId: user.id })
  await memberDialog.getByRole('button', { name: user.displayName }).click()
  const addResponse = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/repo/addMember`,
  )
  await memberDialog.getByRole('button', { name: '确认添加（1）' }).click()
  await addResponse
  await expect(page.getByText('该成员已在代码库中')).toBeVisible()
  await testInfo.attach('repo-members-duplicate-toast', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })

  const after = await rpc<{ items: RepoListRow[] }>(request, 'repo/list')
  expect(after.items.find((item) => item.id === repo.id)?.humanMemberCount).toBe(1)

  await rpc(request, 'repo/delete', { id: repo.id })
})
