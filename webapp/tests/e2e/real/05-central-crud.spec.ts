import {
  anchorComputer,
  expect,
  expectMutation,
  expectMutationBody,
  runPrefix,
  serverUrl,
  test,
} from './fixtures'

test('Repo, Task, Comment, Workflow and Collection read after write on the real Server', async ({
  page,
  request,
}) => {
  const computer = await anchorComputer(request)
  const repoId = `${runPrefix}-repo`
  const taskTitle = `${runPrefix} task`
  const updatedTitle = `${runPrefix} task updated`
  const comment = `${runPrefix} comment`
  const updatedDescription = `${runPrefix} description`
  const waitForPageRpc = (method: string) =>
    page.waitForResponse((response) => response.url() === `${serverUrl}/api/${method}`)

  await page.goto('/repos/create')
  await page.getByRole('button', { name: '固定路径' }).click()
  await page.getByPlaceholder('my-repo').fill(repoId)
  await page.getByPlaceholder('代码库描述（可选）').fill(`${runPrefix} repository`)
  const chooseComputer = page.getByRole('button', { name: '选择 Computer' })
  await chooseComputer.click()
  await page.getByText(computer.displayName, { exact: true }).click()
  await page.getByPlaceholder('~/my-project 或 /home/user/my-project').fill(`/tmp/${repoId}`)
  const { body: repo, response: repoCreateResponse } = await expectMutationBody(
    page,
    'repo/create',
    async () => {
      await page.getByRole('button', { name: '创建', exact: true }).click()
    },
  )
  expect(repoCreateResponse.request().postDataJSON()).toEqual({
    id: repoId,
    repoType: 'local_path',
    computerId: computer.id,
    description: `${runPrefix} repository`,
    localPath: `/tmp/${repoId}`,
    credentialIds: [],
  })
  expect(repo).toMatchObject({ id: repoId, computerId: computer.id, repoType: 'local_path' })

  const repoList = await request.post(`${serverUrl}/api/repo/list`, { data: {} })
  expect(repoList.status()).toBe(200)
  expect((await repoList.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: repoId })]),
  )

  await page.goto(`/repos/${repoId}`)
  await page.getByPlaceholder('代码库描述（可选）').fill(`${runPrefix} repository updated`)
  const { body: repoUpdate, response: repoUpdateResponse } = await expectMutationBody(
    page,
    'repo/update',
    async () => {
      await page.getByRole('button', { name: '保存', exact: true }).click()
    },
  )
  expect(repoUpdateResponse.request().postDataJSON()).toEqual({
    id: repoId,
    description: `${runPrefix} repository updated`,
  })
  expect(repoUpdate).toMatchObject({
    id: repoId,
    description: `${runPrefix} repository updated`,
  })
  const repoPageGetPromise = waitForPageRpc('repo/get')
  await page.reload()
  const repoPageGet = await repoPageGetPromise
  expect(repoPageGet.status()).toBe(200)
  expect(await repoPageGet.json()).toMatchObject({
    id: repoId,
    description: `${runPrefix} repository updated`,
  })
  await expect(page.getByText(`${runPrefix} repository updated`, { exact: true })).toBeVisible()

  await page.goto('/home/tasks/create')
  await page.getByRole('button', { name: repoId, exact: true }).click()
  await page.getByPlaceholder('输入任务标题...').fill(taskTitle)
  await page.getByPlaceholder('详细描述你的任务...').fill(`${runPrefix} initial`)
  const { body: task, response: taskCreateResponse } = await expectMutationBody(
    page,
    'task/create',
    async () => {
      await page.getByRole('button', { name: '创建任务', exact: true }).click()
    },
  )
  expect(taskCreateResponse.request().postDataJSON()).toEqual({
    repoId,
    title: taskTitle,
    description: `${runPrefix} initial`,
    authorId: 'boss',
    authorType: 'human',
  })
  expect(task).toMatchObject({ repoId, title: taskTitle, status: 'open' })

  const taskList = await request.post(`${serverUrl}/api/task/list`, { data: { repoId } })
  expect(taskList.status()).toBe(200)
  expect((await taskList.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: task.id })]),
  )

  await page.goto(`/home/tasks/${task.id}/edit`)
  await page.getByPlaceholder('输入任务标题...').fill(updatedTitle)
  await page.getByPlaceholder('详细描述你的任务...').fill(updatedDescription)
  const { body: taskUpdate, response: taskUpdateResponse } = await expectMutationBody(
    page,
    'task/update',
    async () => {
      await page.getByRole('button', { name: '保存', exact: true }).click()
    },
  )
  expect(taskUpdateResponse.request().postDataJSON()).toEqual({
    id: task.id,
    title: updatedTitle,
    description: updatedDescription,
    authorId: 'boss',
    authorType: 'human',
  })
  expect(taskUpdate).toMatchObject({ id: task.id, title: updatedTitle })
  const taskPageGetPromise = waitForPageRpc('task/get')
  await page.goto(`/home/tasks/${task.id}`)
  const taskPageGet = await taskPageGetPromise
  expect(taskPageGet.status()).toBe(200)
  expect(await taskPageGet.json()).toMatchObject({
    id: task.id,
    title: updatedTitle,
    description: updatedDescription,
  })
  await expect(page.getByText(updatedTitle, { exact: true })).toBeVisible()

  await page.getByPlaceholder('输入指令...').fill(comment)
  const { body: commentBody, response: commentCreateResponse } = await expectMutationBody(
    page,
    'comment/create',
    async () => {
      await page.getByRole('button', { name: '发送（Ctrl/⌘Enter）' }).click()
    },
  )
  expect(commentCreateResponse.request().postDataJSON()).toEqual({
    taskId: task.id,
    content: comment,
    attachmentRefs: [],
  })
  expect(commentBody).toMatchObject({ taskId: task.id, content: comment })
  const comments = await request.post(`${serverUrl}/api/comment/list`, {
    data: { taskId: task.id },
  })
  expect(comments.status()).toBe(200)
  expect((await comments.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ taskId: task.id, content: comment })]),
  )

  await page.goto(`/home/tasks/${task.id}`)
  await expect(page.getByText(comment, { exact: true })).toBeVisible()
  const firstCommentPageListPromise = waitForPageRpc('comment/list')
  const firstCommentTaskGetPromise = waitForPageRpc('task/get')
  await page.reload()
  const firstCommentPageList = await firstCommentPageListPromise
  const firstCommentTaskGet = await firstCommentTaskGetPromise
  expect(firstCommentPageList.status()).toBe(200)
  expect((await firstCommentPageList.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ taskId: task.id, content: comment })]),
  )
  expect(firstCommentTaskGet.status()).toBe(200)
  expect(await firstCommentTaskGet.json()).toMatchObject({ id: task.id, title: updatedTitle })
  await expect(page.getByText(comment, { exact: true })).toBeVisible()

  await page.getByRole('button', { name: '流程' }).click()
  await page.getByRole('button', { name: '结束任务' }).click()
  await page.getByPlaceholder('请填写「结束任务」的评论...').fill(`${runPrefix} completed`)
  const { body: workflowBody, response: workflowResponse } = await expectMutationBody(
    page,
    'comment/create',
    async () => {
      await page.getByRole('button', { name: '发送（Ctrl/⌘Enter）' }).click()
    },
  )
  expect(workflowResponse.request().postDataJSON()).toEqual({
    taskId: task.id,
    content: `${runPrefix} completed`,
    workflowAction: 'end',
    attachmentRefs: [],
  })
  expect(workflowBody).toMatchObject({
    taskId: task.id,
    content: `${runPrefix} completed`,
  })
  const workflowPageGetPromise = waitForPageRpc('task/get')
  const workflowPageCommentsPromise = waitForPageRpc('comment/list')
  await page.reload()
  const workflowPageGet = await workflowPageGetPromise
  const workflowPageComments = await workflowPageCommentsPromise
  expect(workflowPageGet.status()).toBe(200)
  expect(await workflowPageGet.json()).toMatchObject({
    id: task.id,
    status: 'closed',
    workflowStage: 'done',
  })
  expect(workflowPageComments.status()).toBe(200)
  expect((await workflowPageComments.json()).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ taskId: task.id, content: `${runPrefix} completed` }),
    ]),
  )
  await expect(page.getByText(updatedTitle, { exact: true })).toBeVisible()

  const workflowComments = await request.post(`${serverUrl}/api/comment/list`, {
    data: { taskId: task.id },
  })
  expect(workflowComments.status()).toBe(200)
  expect((await workflowComments.json()).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ taskId: task.id, content: `${runPrefix} completed` }),
    ]),
  )
  const completedTasks = await request.post(`${serverUrl}/api/task/list`, { data: { repoId } })
  expect(completedTasks.status()).toBe(200)
  expect((await completedTasks.json()).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: task.id, status: 'closed', workflowStage: 'done' }),
    ]),
  )
  const sessions = await request.post(`${serverUrl}/api/session/list`, {
    data: { computerId: computer.id },
  })
  expect(sessions.status()).toBe(200)

  const commentPageListPromise = waitForPageRpc('comment/list')
  const taskCommentPageGetPromise = waitForPageRpc('task/get')
  await page.reload()
  const commentPageList = await commentPageListPromise
  const taskCommentPageGet = await taskCommentPageGetPromise
  expect(commentPageList.status()).toBe(200)
  expect((await commentPageList.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ taskId: task.id, content: comment })]),
  )
  expect(taskCommentPageGet.status()).toBe(200)
  expect(await taskCommentPageGet.json()).toMatchObject({ id: task.id, title: updatedTitle })
  await expect(page.getByText(updatedTitle, { exact: true })).toBeVisible()
  await expect(page.getByText(comment, { exact: true })).toBeVisible()

  await page.goto('/collections/create')
  await page.getByPlaceholder('我的清单').fill(`${runPrefix} collection`)
  await page.getByText(repoId, { exact: true }).click()
  const { body: collection, response: collectionCreateResponse } = await expectMutationBody(
    page,
    'collection/create',
    async () => {
      await page.getByRole('button', { name: '创建', exact: true }).click()
    },
  )
  expect(collectionCreateResponse.request().postDataJSON()).toEqual({
    name: `${runPrefix} collection`,
    repoIds: [repoId],
  })
  expect(collection).toMatchObject({ name: `${runPrefix} collection`, repoIds: [repoId] })
  await page.goto(`/collections/${collection.id}`)
  await page.getByPlaceholder('清单名称').fill(`${runPrefix} collection updated`)
  await page.getByText(repoId, { exact: true }).click()
  const { body: collectionUpdate, response: collectionUpdateResponse } = await expectMutationBody(
    page,
    'collection/update',
    async () => {
      await page.getByRole('button', { name: '保存', exact: true }).click()
    },
  )
  expect(collectionUpdateResponse.request().postDataJSON()).toEqual({
    id: collection.id,
    name: `${runPrefix} collection updated`,
    repoIds: [],
  })
  expect(collectionUpdate).toMatchObject({
    id: collection.id,
    name: `${runPrefix} collection updated`,
    repoIds: [],
  })
  const collectionPageGetPromise = waitForPageRpc('collection/get')
  await page.reload()
  const collectionPageGet = await collectionPageGetPromise
  expect(collectionPageGet.status()).toBe(200)
  expect(await collectionPageGet.json()).toMatchObject({
    id: collection.id,
    name: `${runPrefix} collection updated`,
    repoIds: [],
  })
  await expect(page.getByText(`${runPrefix} collection updated`, { exact: true })).toBeVisible()
  const collectionList = await request.post(`${serverUrl}/api/collection/list`, { data: {} })
  expect(collectionList.status()).toBe(200)
  expect((await collectionList.json()).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: collection.id, name: `${runPrefix} collection updated` }),
    ]),
  )
  const collectionPageListPromise = waitForPageRpc('collection/list')
  await page.goto('/collections')
  const collectionPageList = await collectionPageListPromise
  expect(collectionPageList.status()).toBe(200)
  expect((await collectionPageList.json()).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: collection.id, name: `${runPrefix} collection updated` }),
    ]),
  )
  await expect(page.getByText(`${runPrefix} collection updated`, { exact: true })).toBeVisible()

  await page.goto(`/collections/${collection.id}`)
  page.once('dialog', (dialog) => dialog.accept())
  const deletedCollectionPageListPromise = waitForPageRpc('collection/list')
  const collectionDeleteResponse = await expectMutation(page, 'collection/delete', async () => {
    await page.getByRole('button', { name: '删除清单' }).click()
  })
  expect(collectionDeleteResponse.request().postDataJSON()).toEqual({ id: collection.id })
  const afterCollectionDelete = await deletedCollectionPageListPromise
  expect(afterCollectionDelete.status()).toBe(200)
  expect((await afterCollectionDelete.json()).items).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ id: collection.id })]),
  )

  await page.goto(`/repos/${repoId}`)
  page.once('dialog', (dialog) => dialog.accept())
  const deletedRepoPageListPromise = waitForPageRpc('repo/list')
  const repoDeleteResponse = await expectMutation(page, 'repo/delete', async () => {
    await page.getByRole('button', { name: '删除代码库' }).click()
  })
  expect(repoDeleteResponse.request().postDataJSON()).toEqual({ id: repoId })
  const finalRepos = await deletedRepoPageListPromise
  expect(finalRepos.status()).toBe(200)
  expect((await finalRepos.json()).items).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ id: repoId })]),
  )
})
