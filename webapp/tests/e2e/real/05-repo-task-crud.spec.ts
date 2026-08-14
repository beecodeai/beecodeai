import { anchorComputer, expect, expectMutation, runPrefix, serverUrl, test } from './fixtures'

test('Repo and Task UI mutations read back from the real Server', async ({ page, request }) => {
  const computer = await anchorComputer(request)
  const repoId = `${runPrefix}-repo`
  const taskTitle = `${runPrefix} task`
  const updatedTitle = `${runPrefix} task updated`
  const updatedDescription = `${runPrefix} description`
  type PageRpcResult = { status: number; body: unknown }
  type PageRpcWaiter = {
    resolve: (result: PageRpcResult) => void
    reject: (error: unknown) => void
  }
  const pageRpcWaiters = new Map<string, PageRpcWaiter[]>()
  await page.route(`${serverUrl}/api/**`, async (route) => {
    const method = new URL(route.request().url()).pathname.slice('/api/'.length)
    const waiter = pageRpcWaiters.get(method)?.shift()
    if (!waiter) {
      await route.continue()
      return
    }
    try {
      const fetchUpstream = route.fetch.bind(route)
      const upstream = await fetchUpstream()
      const text = await upstream.text()
      await route.fulfill({ response: upstream, body: text })
      waiter.resolve({ status: upstream.status(), body: JSON.parse(text) })
    } catch (error) {
      waiter.reject(error)
      await route.abort()
    }
  })
  const waitForPageRpc = (method: string) =>
    new Promise<PageRpcResult>((resolve, reject) => {
      const waiters = pageRpcWaiters.get(method) ?? []
      waiters.push({ resolve, reject })
      pageRpcWaiters.set(method, waiters)
    })

  await page.goto('/repos')
  await page.getByRole('button', { name: '创建代码库' }).click()
  await page.getByRole('button', { name: '固定路径' }).click()
  await page.getByPlaceholder('my-repo').fill(repoId)
  await page.getByPlaceholder('代码库描述（可选）').fill(`${runPrefix} repository`)
  const chooseComputer = page.getByRole('button', { name: '选择 Computer' })
  await chooseComputer.click()
  await page.getByText(computer.displayName, { exact: true }).click()
  await page.getByPlaceholder('~/my-project 或 /home/user/my-project').fill(`/tmp/${repoId}`)
  const repoCreateResponse = await expectMutation(page, 'repo/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(repoCreateResponse.request().postDataJSON()).toEqual({
    id: repoId,
    repoType: 'local_path',
    computerId: computer.id,
    description: `${runPrefix} repository`,
    localPath: `/tmp/${repoId}`,
    credentialIds: [],
  })
  await expect(page).toHaveURL(/\/repos$/)

  const repoList = await request.post(`${serverUrl}/api/repo/list`, { data: {} })
  expect(repoList.status()).toBe(200)
  expect((await repoList.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: repoId })]),
  )

  await page.goto(`/repos/${repoId}`)
  const updatedLocalPath = `/tmp/${repoId}-updated`
  await page.getByPlaceholder('~/my-project 或 /home/user/my-project').fill(updatedLocalPath)
  await page.getByPlaceholder('代码库描述（可选）').fill(`${runPrefix} repository updated`)
  const repoUpdateResponse = await expectMutation(page, 'repo/update', async () => {
    await page.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(repoUpdateResponse.request().postDataJSON()).toEqual({
    id: repoId,
    localPath: updatedLocalPath,
    description: `${runPrefix} repository updated`,
    credentialIds: [],
  })
  await expect(page).toHaveURL(/\/repos$/)
  const repoPageGetPromise = waitForPageRpc('repo/get')
  await page.goto(`/repos/${repoId}`)
  const repoPageGet = await repoPageGetPromise
  expect(repoPageGet.status).toBe(200)
  expect(repoPageGet.body).toMatchObject({
    id: repoId,
    localPath: updatedLocalPath,
    description: `${runPrefix} repository updated`,
  })
  await expect(page.getByText(`${runPrefix} repository updated`, { exact: true })).toBeVisible()

  page.once('dialog', (dialog) => dialog.accept())
  const deletedRepoPageListPromise = waitForPageRpc('repo/list')
  const repoDeleteResponse = await expectMutation(page, 'repo/delete', async () => {
    await page.getByRole('button', { name: '删除代码库' }).click()
  })
  expect(repoDeleteResponse.request().postDataJSON()).toEqual({ id: repoId })
  const deletedRepos = await deletedRepoPageListPromise
  expect(deletedRepos.status).toBe(200)
  expect(deletedRepos.body.items).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ id: repoId })]),
  )

  const taskRepoId = `${runPrefix}-task-repo`
  await page.getByRole('button', { name: '创建代码库' }).click()
  await page.getByRole('button', { name: '固定路径' }).click()
  await page.getByPlaceholder('my-repo').fill(taskRepoId)
  await page.getByPlaceholder('代码库描述（可选）').fill(`${runPrefix} task repository`)
  await page.getByRole('button', { name: '选择 Computer' }).click()
  await page.getByText(computer.displayName, { exact: true }).click()
  await page.getByPlaceholder('~/my-project 或 /home/user/my-project').fill(`/tmp/${taskRepoId}`)
  const taskRepoCreateResponse = await expectMutation(page, 'repo/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(taskRepoCreateResponse.request().postDataJSON()).toEqual({
    id: taskRepoId,
    repoType: 'local_path',
    computerId: computer.id,
    description: `${runPrefix} task repository`,
    localPath: `/tmp/${taskRepoId}`,
    credentialIds: [],
  })
  await expect(page).toHaveURL(/\/repos$/)

  await page.goto('/home/tasks/create')
  await page.getByRole('button', { name: taskRepoId, exact: true }).click()
  await page.getByPlaceholder('输入任务标题...').fill(taskTitle)
  await page
    .locator('[contenteditable="true"][data-placeholder="详细描述你的任务..."]')
    .fill(`${runPrefix} initial`)
  const taskCreatePageGetPromise = waitForPageRpc('task/get')
  const taskCreateResponse = await expectMutation(page, 'task/create', async () => {
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
  })
  expect(taskCreateResponse.request().postDataJSON()).toEqual({
    repoId: taskRepoId,
    title: taskTitle,
    description: `${runPrefix} initial`,
    authorId: 'boss',
    authorType: 'human',
  })

  await expect(page).toHaveURL(/\/home\/tasks\/[^/]+$/)
  const task = { id: page.url().split('/').pop()! }
  const taskCreatePageGet = await taskCreatePageGetPromise
  expect(taskCreatePageGet.status).toBe(200)
  expect(taskCreatePageGet.body).toMatchObject({ id: task.id, title: taskTitle })

  const taskList = await request.post(`${serverUrl}/api/task/list`, {
    data: { repoId: taskRepoId },
  })
  expect(taskList.status()).toBe(200)
  expect((await taskList.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: task.id })]),
  )

  await page.goto(`/home/tasks/${task.id}/edit`)
  await page.getByPlaceholder('输入任务标题...').fill(updatedTitle)
  await page
    .locator('[contenteditable="true"][data-placeholder="详细描述你的任务..."]')
    .fill(updatedDescription)
  const taskPageGetPromise = waitForPageRpc('task/get')
  const taskUpdateResponse = await expectMutation(page, 'task/update', async () => {
    await page.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(taskUpdateResponse.request().postDataJSON()).toEqual({
    id: task.id,
    title: updatedTitle,
    description: updatedDescription,
    isRecurring: false,
  })
  await expect(page).toHaveURL(new RegExp(`/home/tasks/${task.id}$`))
  const taskPageGet = await taskPageGetPromise
  expect(taskPageGet.status).toBe(200)
  expect(taskPageGet.body).toMatchObject({
    id: task.id,
    title: updatedTitle,
    description: updatedDescription,
  })
  await expect(page.getByText(updatedTitle, { exact: true })).toBeVisible()

  const closedTaskPageGetPromise = waitForPageRpc('task/get')
  const taskCloseResponse = await expectMutation(page, 'task/close', async () => {
    await page.getByRole('button', { name: '关闭任务' }).click()
  })
  expect(taskCloseResponse.request().postDataJSON()).toEqual({ id: task.id })
  const closedTaskPageGet = await closedTaskPageGetPromise
  expect(closedTaskPageGet.status).toBe(200)
  expect(closedTaskPageGet.body).toMatchObject({ id: task.id, status: 'closed' })
  await expect(page.getByRole('button', { name: '重新打开' })).toBeVisible()
})
