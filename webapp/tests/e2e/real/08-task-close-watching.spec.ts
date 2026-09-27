import { anchorComputer, expect, expectMutation, postRpc, rpc, runPrefix, test } from './fixtures'

test('closing a watched Task keeps the watch toggle on without a refresh', async ({
  page,
  request,
}) => {
  const computer = await anchorComputer(request)
  const repoName = `${runPrefix} Watch Repo`
  const taskTitle = `${runPrefix} watched task`

  const repo = await rpc<{ id: number }>(request, 'repo/create', {
    name: repoName,
    repoType: 'local_path',
    computerId: computer.id,
    localPath: `/tmp/${runPrefix}-watch-repo`,
  })

  await page.goto('/home/tasks/create')
  const repoPill = page.getByRole('button', { name: repoName, exact: true })
  if ((await repoPill.count()) === 0) {
    // 虚拟清单只平铺置顶库：目标库不在平铺区。有平铺胶囊时入口是「更多…」，
    // 没有时是「选择代码库」；两者都打开同一个全量选择弹层。
    await page.getByRole('button', { name: /^(选择代码库|更多…)$/ }).click()
  }
  await repoPill.click()
  await page.getByPlaceholder('输入任务标题...').fill(taskTitle)
  const createResponse = await expectMutation(page, 'task/create', async () => {
    await page.locator('form').getByRole('button', { name: '创建任务', exact: true }).click()
  })
  const created = await createResponse.json()
  const taskId = created.id as number
  expect(Number.isSafeInteger(taskId) && taskId > 0).toBe(true)
  await expect(page).toHaveURL(new RegExp(`/home/tasks/${taskId}$`))

  // 创建者自动关注；详情弹层「关注动态」应为开
  const titleSlot = page.locator('[data-task-title-slot="true"]')
  await titleSlot.click()
  const sheet = page.getByRole('dialog')
  await expect(sheet.getByRole('switch', { name: '关注动态' })).toBeChecked()
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()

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

  // 不刷新页面，重新打开详情弹层：开关必须仍为开
  await titleSlot.click()
  const reopenedSheet = page.getByRole('dialog')
  const watchSwitchAfterClose = reopenedSheet.getByRole('switch', { name: '关注动态' })
  await expect(reopenedSheet.getByText(taskTitle)).toBeVisible()
  await expect(watchSwitchAfterClose).toBeChecked()
  const watchRow = reopenedSheet.getByText('关注动态', { exact: true }).locator('..')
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
