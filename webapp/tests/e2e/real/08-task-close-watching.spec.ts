import {
  anchorComputer,
  createTeam,
  expect,
  expectMutation,
  openCreateTaskDialog,
  postRpc,
  rpc,
  runPrefix,
  selectTaskTeam,
  test,
} from './fixtures'

test('closing a watched Task keeps the watch toggle on without a refresh', async ({
  page,
  request,
}) => {
  const computer = await anchorComputer(request)
  const team = await createTeam(request, 'Watch Team')
  const repoName = `${runPrefix} Watch Repo`
  const taskTitle = `${runPrefix} watched task`

  const repo = await rpc<{ id: number }>(request, 'repo/create', {
    teamId: team.id,
    name: repoName,
    repoType: 'local_path',
    computerId: computer.id,
    localPath: `/tmp/${runPrefix}-watch-repo`,
  })

  await openCreateTaskDialog(page)
  // 建任务页只平铺当前团队的库：先切到目标团队，库才可选
  await selectTaskTeam(page, team.name)
  const repoPill = page.getByRole('button', { name: repoName, exact: true })
  const repoEntry = page.getByRole('button', { name: /^(选择代码库|更多…)$/ })
  // 代码库列表异步加载：先等目标胶囊或「更多…/选择代码库」入口出现再分支，避免抢跑。
  await expect(repoPill.or(repoEntry).first()).toBeVisible()
  if ((await repoPill.count()) === 0) {
    // 虚拟清单只平铺置顶库：目标库不在平铺区。有平铺胶囊时入口是「更多…」，
    // 没有时是「选择代码库」；两者都打开同一个全量选择弹层。
    await repoEntry.click()
    // 弹层行按钮的可访问名含副标题（地址/路径），按可见名称精确点标签文本。
    await page
      .getByRole('dialog', { name: '选择代码库' })
      .getByText(repoName, { exact: true })
      .click()
  } else {
    await repoPill.click()
  }
  await page.getByPlaceholder('输入任务标题...').fill(taskTitle)
  const createResponse = await expectMutation(page, 'task/create', async () => {
    await page.locator('form').getByRole('button', { name: '创建任务', exact: true }).click()
  })
  const created = await createResponse.json()
  const taskId = created.id as number
  expect(Number.isSafeInteger(taskId) && taskId > 0).toBe(true)
  await expect(page).toHaveURL(new RegExp(`/home/tasks/${taskId}$`))

  // 创建者自动关注；任务详情设置页「关注动态」应为开
  const titleSlot = page.locator('[data-task-title-slot="true"]')
  await titleSlot.click()
  await expect(page).toHaveURL(new RegExp(`/home/tasks/${taskId}/edit$`))
  await expect(page.getByRole('button', { name: '关注动态' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(`/home/tasks/${taskId}$`))

  // 可见入口关闭任务
  const closeResponse = await expectMutation(page, 'task/close', async () => {
    await page.getByRole('button', { name: '关闭任务' }).click()
    await page.getByRole('dialog').getByRole('button', { name: '关闭任务' }).click()
  })
  expect(await closeResponse.json()).toMatchObject({
    status: 'closed',
    watching: true,
    pinnedAt: null,
  })

  // 不刷新页面，重新打开任务详情设置页：开关必须仍为开
  await titleSlot.click()
  await expect(page).toHaveURL(new RegExp(`/home/tasks/${taskId}/edit$`))
  const watchSwitchAfterClose = page.getByRole('button', { name: '关注动态' })
  await expect(page.getByText(taskTitle)).toBeVisible()
  await expect(watchSwitchAfterClose).toHaveAttribute('aria-pressed', 'true')
  const watchRow = page.getByText('关注动态', { exact: true }).locator('..')
  await watchRow.scrollIntoViewIfNeeded()
  await watchRow.screenshot({ path: 'test-results/task-close-watching-switch.png' })
  await page.screenshot({ path: 'test-results/task-close-watching.png' })

  // 服务端读接口一致
  const view = await postRpc(request, 'task/get', { id: taskId })
  expect(view.status()).toBe(200)
  expect(await view.json()).toMatchObject({ watching: true, pinnedAt: null })

  // 清理：删除本轮代码库（任务随库软删保留历史）
  await rpc(request, 'repo/delete', { id: repo.id })
})
