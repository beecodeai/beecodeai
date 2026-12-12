import {
  anchorComputer,
  createTeam,
  expect,
  expectMutation,
  openCreateTaskDialog,
  postRpc,
  runPrefix,
  selectTaskTeam,
  submitCreateTask,
  test,
  webappUrl,
} from './fixtures'

test('Repo and Task UI mutations read back from the real Server', async ({ page, request }) => {
  const computer = await anchorComputer(request)
  const team = await createTeam(request, 'CRUD Team')
  const repoName = `${runPrefix} Repo`
  const repoPath = `/tmp/${runPrefix}-repo`
  const taskTitle = `${runPrefix} task`
  const updatedTitle = `${runPrefix} task updated`
  const updatedDescription = `${runPrefix} description`
  type PageRpcResult = { status: number; body: unknown }
  type PageRpcWaiter = {
    resolve: (result: PageRpcResult) => void
    reject: (error: unknown) => void
  }
  const pageRpcWaiters = new Map<string, PageRpcWaiter[]>()
  await page.route(`${webappUrl}/api/**`, async (route) => {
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

  // 与团队详情页「创建代码库」同一个入口，直接带上归属团队
  await page.goto(`/repos/create?team=${team.id}`)
  await page.getByRole('button', { name: '本地路径' }).click()
  await page.getByPlaceholder('例如：官方网站').fill(repoName)
  await page.getByPlaceholder('代码库描述（可选）').fill(`${runPrefix} repository`)
  const chooseComputer = page.getByRole('button', { name: '选择电脑' })
  await chooseComputer.click()
  await page.getByRole('button', { name: computer.name, exact: true }).click()
  await page.getByPlaceholder(String.raw`例如 C:\\work\\project 或 ~/my-project`).fill(repoPath)
  const repoCreateResponse = await expectMutation(page, 'repo/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(repoCreateResponse.request().postDataJSON()).toEqual({
    teamId: team.id,
    name: repoName,
    repoType: 'local_path',
    computerId: computer.id,
    description: `${runPrefix} repository`,
    localPath: repoPath,
  })
  const createdRepo = await repoCreateResponse.json()
  const repoId = createdRepo.id as number
  expect(Number.isSafeInteger(repoId) && repoId > 0).toBe(true)
  // 创建后落到新代码库的编辑页
  await expect(page).toHaveURL(new RegExp('/repos/' + repoId + '$'))

  const repoList = await postRpc(request, 'repo/list')
  expect(repoList.status()).toBe(200)
  expect((await repoList.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: repoId })]),
  )

  await page.goto(`/repos/${repoId}`)
  const updatedLocalPath = `${repoPath}-updated`
  await page
    .getByPlaceholder(String.raw`例如 C:\\work\\project 或 ~/my-project`)
    .fill(updatedLocalPath)
  await page.getByPlaceholder('代码库描述（可选）').fill(`${runPrefix} repository updated`)
  const repoUpdateResponse = await expectMutation(page, 'repo/update', async () => {
    await page.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(repoUpdateResponse.request().postDataJSON()).toEqual({
    id: repoId,
    name: repoName,
    computerId: computer.id,
    localPath: updatedLocalPath,
    description: `${runPrefix} repository updated`,
  })
  // 保存后留在代码库编辑页
  await expect(page).toHaveURL(new RegExp('/repos/' + repoId + '$'))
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

  await page.getByRole('button', { name: '删除代码库' }).click()
  const deleteSheet = page.getByRole('dialog')
  await expect(deleteSheet.getByText(`删除「${repoName}」`)).toBeVisible()
  const deletedRepoPageListPromise = waitForPageRpc('repo/list')
  const repoDeleteResponse = await expectMutation(page, 'repo/delete', async () => {
    await deleteSheet.getByRole('button', { name: '删除', exact: true }).click()
  })
  expect(repoDeleteResponse.request().postDataJSON()).toEqual({ id: repoId })
  const deletedRepos = await deletedRepoPageListPromise
  expect(deletedRepos.status).toBe(200)
  expect(deletedRepos.body.items).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ id: repoId })]),
  )

  const taskRepoName = `${runPrefix} Task Repo`
  const taskRepoPath = `/tmp/${runPrefix}-task-repo`
  await page.goto(`/repos/create?team=${team.id}`)
  await page.getByRole('button', { name: '本地路径' }).click()
  await page.getByPlaceholder('例如：官方网站').fill(taskRepoName)
  await page.getByPlaceholder('代码库描述（可选）').fill(`${runPrefix} task repository`)
  await page.getByRole('button', { name: '选择电脑' }).click()
  await page.getByRole('button', { name: computer.name, exact: true }).click()
  await page.getByPlaceholder(String.raw`例如 C:\\work\\project 或 ~/my-project`).fill(taskRepoPath)
  const taskRepoCreateResponse = await expectMutation(page, 'repo/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(taskRepoCreateResponse.request().postDataJSON()).toEqual({
    teamId: team.id,
    name: taskRepoName,
    repoType: 'local_path',
    computerId: computer.id,
    description: `${runPrefix} task repository`,
    localPath: taskRepoPath,
  })
  const createdTaskRepo = await taskRepoCreateResponse.json()
  const taskRepoId = createdTaskRepo.id as number
  expect(Number.isSafeInteger(taskRepoId) && taskRepoId > 0).toBe(true)
  await expect(page).toHaveURL(new RegExp('/repos/' + taskRepoId + '$'))

  await openCreateTaskDialog(page)
  // 建任务页只平铺当前团队的库：先切到目标团队，库才可选
  await selectTaskTeam(page, team.name)
  const taskRepoPill = page.getByRole('button', { name: taskRepoName, exact: true })
  const repoPickerEntry = page.getByRole('button', { name: /^(选择代码库|更多…)$/ })
  // 仓库区数据加载完成前胶囊和入口都可能还没出现；先等其中一个可见再决定走哪条路，
  // 避免在列表未就绪时误判「没有胶囊」，卡在永远不会出现的入口上。
  await expect(taskRepoPill.or(repoPickerEntry).first()).toBeVisible()
  if ((await taskRepoPill.count()) === 0) {
    // 虚拟清单只平铺置顶库：目标库不在平铺区。有平铺胶囊时入口是「更多…」，
    // 没有时是「选择代码库」；两者都打开同一个全量选择弹层。
    await repoPickerEntry.click()
  }
  await taskRepoPill.click()
  const taskCreatePageGetPromise = waitForPageRpc('task/get')
  // 编辑器里一个换行就是一个段落，Markdown 段落之间是空行（标题取第一段）。
  const taskCreateText = `${taskTitle}\n${runPrefix} initial`
  const taskCreateResponse = await submitCreateTask(page, taskCreateText)
  expect(taskCreateResponse.request().postDataJSON()).toMatchObject({
    teamId: team.id,
    repoId: taskRepoId,
    title: taskTitle,
    description: `${taskTitle}\n\n${runPrefix} initial`,
    isRecurring: false,
  })

  await expect(page).toHaveURL(/\/home\/tasks\/[^/]+$/)
  const task = { id: Number(page.url().split('/').pop()) }
  expect(Number.isSafeInteger(task.id) && task.id > 0).toBe(true)
  const taskCreatePageGet = await taskCreatePageGetPromise
  expect(taskCreatePageGet.status).toBe(200)
  expect(taskCreatePageGet.body).toMatchObject({
    id: task.id,
    title: taskTitle,
  })

  const taskList = await postRpc(request, 'task/list', { repoId: taskRepoId })
  expect(taskList.status()).toBe(200)
  expect((await taskList.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: task.id })]),
  )

  await page.goto(`/home/tasks/${task.id}/edit`)
  // 标题在单行对话框里改，描述在整页层里改：两次独立的 task/update。
  const taskTitleGetPromise = waitForPageRpc('task/get')
  await page.getByRole('button', { name: '编辑', exact: true }).first().click()
  const titleDialog = page.getByRole('dialog', { name: '编辑任务标题' })
  await titleDialog.getByLabel('标题').fill(updatedTitle)
  const titleUpdateResponse = await expectMutation(page, 'task/update', async () => {
    await titleDialog.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(titleUpdateResponse.request().postDataJSON()).toMatchObject({
    id: task.id,
    title: updatedTitle,
  })
  expect((await taskTitleGetPromise).status).toBe(200)
  await expect(page.getByRole('heading', { name: updatedTitle, exact: true })).toBeVisible()

  const taskDescriptionGetPromise = waitForPageRpc('task/get')
  await page.getByRole('button', { name: '编辑', exact: true }).nth(1).click()
  const descriptionDialog = page.getByRole('dialog', { name: '编辑描述' })
  await descriptionDialog
    .locator('[contenteditable="true"][data-placeholder="详细描述你的任务..."]')
    .fill(updatedDescription)
  const descriptionUpdateResponse = await expectMutation(page, 'task/update', async () => {
    await descriptionDialog.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(descriptionUpdateResponse.request().postDataJSON()).toMatchObject({
    id: task.id,
    description: updatedDescription,
  })
  // 编辑保存后留在编辑页
  await expect(page).toHaveURL(new RegExp(`/home/tasks/${task.id}/edit$`))
  const taskDescriptionGet = await taskDescriptionGetPromise
  expect(taskDescriptionGet.status).toBe(200)
  expect(taskDescriptionGet.body).toMatchObject({
    id: task.id,
    title: updatedTitle,
    description: updatedDescription,
  })
  await expect(page.getByText(updatedDescription, { exact: true })).toBeVisible()
  // 回到任务详情页执行后续关闭
  await page.goto(`/home/tasks/${task.id}`)
  await expect(page.getByRole('heading', { name: updatedTitle, exact: true })).toBeVisible()

  const closedTaskPageGetPromise = waitForPageRpc('task/get')
  const taskCloseResponse = await expectMutation(page, 'task/close', async () => {
    await page.getByRole('button', { name: '关闭任务' }).click()
    await page.getByRole('dialog').getByRole('button', { name: '关闭任务' }).click()
  })
  expect(taskCloseResponse.request().postDataJSON()).toEqual({ id: task.id })
  const closedTaskPageGet = await closedTaskPageGetPromise
  expect(closedTaskPageGet.status).toBe(200)
  expect(closedTaskPageGet.body).toMatchObject({
    id: task.id,
    status: 'closed',
  })
  await expect(page.getByRole('button', { name: '重新打开' })).toBeVisible()
})

test('Repo edit clears description and resets branch to main', async ({ page, request }) => {
  const team = await createTeam(request, 'Repo Edit Team')
  const repoName = runPrefix + ' git repo'
  const gitDescription = runPrefix + ' git description'
  const createResponse = await postRpc(request, 'repo/create', {
    teamId: team.id,
    name: repoName,
    repoType: 'git',
    gitUrl: 'https://github.com/example/repo.git',
    description: gitDescription,
    branch: 'develop',
  })
  expect(createResponse.status(), 'repo/create failed: ' + (await createResponse.text())).toBe(200)
  const repoId = ((await createResponse.json()) as { id: number }).id
  expect(Number.isSafeInteger(repoId) && repoId > 0).toBe(true)

  await page.goto(`/repos/${repoId}`)
  await expect(page.getByPlaceholder('代码库描述（可选）')).toHaveValue(gitDescription)
  await expect(page.getByPlaceholder('main')).toHaveValue('develop')

  // 清空描述与分支 → 提交 null
  await page.getByPlaceholder('代码库描述（可选）').fill('')
  await page.getByPlaceholder('main').fill('')
  const cleared = await expectMutation(page, 'repo/update', async () => {
    await page.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(cleared.request().postDataJSON()).toEqual({
    id: repoId,
    name: repoName,
    gitUrl: 'https://github.com/example/repo.git',
    branch: null,
    description: null,
  })
  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await expect(page.getByPlaceholder('main')).toHaveValue('main')
  await expect(page.getByPlaceholder('代码库描述（可选）')).toHaveValue('')

  // 刷新后一致
  await page.goto(`/repos/${repoId}`)
  await expect(page.getByPlaceholder('main')).toHaveValue('main')
  await expect(page.getByPlaceholder('代码库描述（可选）')).toHaveValue('')

  // 纯空白也归一为 null（trim 后空值语义）
  await page.getByPlaceholder('代码库描述（可选）').fill('   ')
  await page.getByPlaceholder('main').fill('   ')
  const blank = await expectMutation(page, 'repo/update', async () => {
    await page.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(blank.request().postDataJSON()).toEqual({
    id: repoId,
    name: repoName,
    gitUrl: 'https://github.com/example/repo.git',
    branch: null,
    description: null,
  })
})
