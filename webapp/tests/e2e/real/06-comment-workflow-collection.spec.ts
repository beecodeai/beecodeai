import {
  anchorComputer,
  expect,
  expectMutation,
  postRpc,
  runPrefix,
  serverUrl,
  test,
} from './fixtures'

test('Comment, Workflow and Collection UI mutations read back from the real Server', async ({
  page,
  request,
}) => {
  const computer = await anchorComputer(request)
  const repoName = `${runPrefix} Central Repo`
  const repoPath = `/tmp/${runPrefix}-central-repo`
  const taskTitle = `${runPrefix} central task`
  const comment = `${runPrefix} comment`
  const workflowContent = `${runPrefix} completed`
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
      const upstream = await route.fetch()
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

  // The real UI creates one same-Computer Repo and Task as the three target blocks' fixture.
  await page.goto('/repos')
  await page.getByRole('button', { name: '创建代码库' }).click()
  await page.getByRole('button', { name: '本地路径' }).click()
  await page.getByPlaceholder('例如：官方网站').fill(repoName)
  await page.getByPlaceholder('代码库描述（可选）').fill(`${runPrefix} central repository`)
  await page.getByRole('button', { name: '选择 Computer' }).click()
  await page.getByRole('button', { name: computer.name, exact: true }).click()
  await page.getByPlaceholder(String.raw`例如 C:\\work\\project 或 ~/my-project`).fill(repoPath)
  const repoCreateResponse = await expectMutation(page, 'repo/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(repoCreateResponse.request().postDataJSON()).toEqual({
    name: repoName,
    repoType: 'local_path',
    computerId: computer.id,
    description: `${runPrefix} central repository`,
    localPath: repoPath,
  })
  const createdRepo = await repoCreateResponse.json()
  const repoId = createdRepo.id as number
  expect(Number.isSafeInteger(repoId) && repoId > 0).toBe(true)
  await expect(page).toHaveURL(/\/repos$/)

  await page.goto('/home/tasks/create')
  const repoPill = page.getByRole('button', { name: repoName, exact: true })
  if ((await repoPill.count()) === 0) {
    await page.getByRole('button', { name: '选择代码库' }).click()
  }
  await repoPill.click()
  await page.getByPlaceholder('输入任务标题...').fill(taskTitle)
  await page
    .locator('[contenteditable="true"][data-placeholder="详细描述你的任务..."]')
    .fill(`${runPrefix} initial`)
  const taskCreatePageGetPromise = waitForPageRpc('task/get')
  const taskCreateResponse = await expectMutation(page, 'task/create', async () => {
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
  })
  expect(taskCreateResponse.request().postDataJSON()).toEqual({
    repoId,
    title: taskTitle,
    description: `${runPrefix} initial`,
  })
  await expect(page).toHaveURL(/\/home\/tasks\/[^/]+$/)
  const taskId = Number(page.url().split('/').pop())
  expect(Number.isSafeInteger(taskId) && taskId > 0).toBe(true)
  const taskCreatePageGet = await taskCreatePageGetPromise
  expect(taskCreatePageGet.status).toBe(200)
  expect(taskCreatePageGet.body).toMatchObject({
    id: taskId,
    repoId,
    title: taskTitle,
  })

  await page.locator('[contenteditable="true"][data-placeholder="输入指令..."]').fill(comment)
  const commentCreateResponse = await expectMutation(page, 'comment/create', async () => {
    await page.getByRole('button', { name: '发送（Ctrl/⌘Enter）' }).click()
  })
  expect(commentCreateResponse.request().postDataJSON()).toEqual({
    taskId,
    content: comment,
    attachmentRefs: [],
  })
  const commentPageEventsPromise = waitForPageRpc('task/getEvents')
  const commentPageTaskPromise = waitForPageRpc('task/get')
  await page.reload()
  const commentPageEvents = await commentPageEventsPromise
  const commentPageTask = await commentPageTaskPromise
  expect(commentPageEvents.status).toBe(200)
  expect(commentPageEvents.body.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ taskId, type: 'comment', content: comment }),
    ]),
  )
  expect(commentPageTask.status).toBe(200)
  expect(commentPageTask.body).toMatchObject({
    id: taskId,
    repoId,
    title: taskTitle,
  })
  await expect(page.getByText(comment, { exact: true })).toBeVisible()

  await page.getByRole('button', { name: '流程' }).click()
  await page.getByRole('button', { name: '结束任务' }).click()
  await page
    .locator('[contenteditable="true"][data-placeholder="可选：补充「结束任务」的说明..."]')
    .fill(workflowContent)
  const workflowResponse = await expectMutation(page, 'comment/create', async () => {
    await page.getByRole('button', { name: '发送（Ctrl/⌘Enter）' }).click()
  })
  expect(workflowResponse.request().postDataJSON()).toEqual({
    taskId,
    content: workflowContent,
    workflowAction: 'end',
    attachmentRefs: [],
  })
  const workflowPageTaskPromise = waitForPageRpc('task/get')
  const workflowPageEventsPromise = waitForPageRpc('task/getEvents')
  await page.reload()
  const workflowPageTask = await workflowPageTaskPromise
  const workflowPageEvents = await workflowPageEventsPromise
  expect(workflowPageTask.status).toBe(200)
  expect(workflowPageTask.body).toMatchObject({
    id: taskId,
    status: 'open',
    workflowStage: 'done',
  })
  expect(workflowPageEvents.status).toBe(200)
  expect(workflowPageEvents.body.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ taskId, type: 'comment', content: comment }),
      expect.objectContaining({
        taskId,
        type: 'workflow_action',
        workflowAction: 'end',
        content: workflowContent,
      }),
    ]),
  )
  await expect(page.getByRole('heading', { name: taskTitle, exact: true })).toBeVisible()
  await expect(page.getByText(comment, { exact: true })).toBeVisible()

  const workflowComments = await postRpc(request, 'task/getEvents', { taskId })
  expect(workflowComments.status()).toBe(200)
  expect((await workflowComments.json()).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ taskId, content: comment }),
      expect.objectContaining({ taskId, content: workflowContent }),
    ]),
  )
  const workflowTasks = await postRpc(request, 'task/list', { repoId })
  expect(workflowTasks.status()).toBe(200)
  expect((await workflowTasks.json()).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: taskId,
        status: 'open',
        workflowStage: 'done',
      }),
    ]),
  )

  await page.goto('/collections/create')
  await page.getByPlaceholder('我的清单').fill(`${runPrefix} collection`)
  await page.getByText(repoName, { exact: true }).click()
  const collectionCreatePageListPromise = waitForPageRpc('collection/list')
  const collectionCreateResponse = await expectMutation(page, 'collection/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(collectionCreateResponse.request().postDataJSON()).toEqual({
    name: `${runPrefix} collection`,
    repoIds: [repoId],
  })
  await expect(page).toHaveURL(/\/collections$/)
  const collectionCreatePageList = await collectionCreatePageListPromise
  expect(collectionCreatePageList.status).toBe(200)
  expect(collectionCreatePageList.body.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: `${runPrefix} collection`,
        repoIds: [repoId],
      }),
    ]),
  )
  const createdCollection = collectionCreatePageList.body.items.find(
    (item: { name?: string }) => item.name === `${runPrefix} collection`,
  )
  expect(createdCollection).toMatchObject({
    name: `${runPrefix} collection`,
    repoIds: [repoId],
  })
  const collectionId = createdCollection.id
  const collectionCreateDetailListPromise = waitForPageRpc('collection/list')
  await page.getByRole('button', { name: `打开清单 ${runPrefix} collection` }).click()
  await expect(page).toHaveURL(new RegExp(`/collections/${collectionId}$`))
  const collectionCreateDetailList = await collectionCreateDetailListPromise
  expect(collectionCreateDetailList.status).toBe(200)
  expect(collectionCreateDetailList.body.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: collectionId,
        name: `${runPrefix} collection`,
        repoIds: [repoId],
      }),
    ]),
  )
  await expect(page.getByText(`${runPrefix} collection`, { exact: true })).toBeVisible()

  await page.getByPlaceholder('清单名称').fill(`${runPrefix} collection updated`)
  await page.getByText(repoName, { exact: true }).click()
  const collectionUpdatePageListPromise = waitForPageRpc('collection/list')
  const collectionUpdateResponse = await expectMutation(page, 'collection/update', async () => {
    await page.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(collectionUpdateResponse.request().postDataJSON()).toEqual({
    id: collectionId,
    name: `${runPrefix} collection updated`,
    repoIds: [],
  })
  await expect(page).toHaveURL(/\/collections$/)
  const collectionUpdatePageList = await collectionUpdatePageListPromise
  expect(collectionUpdatePageList.status).toBe(200)
  expect(collectionUpdatePageList.body.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: collectionId,
        name: `${runPrefix} collection updated`,
        repoIds: [],
      }),
    ]),
  )
  await expect(page.getByText(`${runPrefix} collection updated`, { exact: true })).toBeVisible()

  const collectionUpdateDetailListPromise = waitForPageRpc('collection/list')
  await page.getByRole('button', { name: `打开清单 ${runPrefix} collection updated` }).click()
  await expect(page).toHaveURL(new RegExp(`/collections/${collectionId}$`))
  const collectionUpdateDetailList = await collectionUpdateDetailListPromise
  expect(collectionUpdateDetailList.status).toBe(200)
  expect(collectionUpdateDetailList.body.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: collectionId,
        name: `${runPrefix} collection updated`,
        repoIds: [],
      }),
    ]),
  )
  await expect(page.getByPlaceholder('清单名称')).toHaveValue(`${runPrefix} collection updated`)

  page.once('dialog', (dialog) => dialog.accept())
  const deletedCollectionPageListPromise = waitForPageRpc('collection/list')
  const collectionDeleteResponse = await expectMutation(page, 'collection/delete', async () => {
    await page.getByRole('button', { name: '删除清单' }).click()
  })
  expect(collectionDeleteResponse.request().postDataJSON()).toEqual({
    id: collectionId,
  })
  const deletedCollections = await deletedCollectionPageListPromise
  expect(deletedCollections.status).toBe(200)
  expect(deletedCollections.body.items).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ id: collectionId })]),
  )
  await expect(page.getByText('还没有自定义清单，点击右上角创建', { exact: true })).toBeVisible()
})
