import { anchorComputer, expect, runPrefix, serverUrl, test } from './fixtures'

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

  const repoCreate = await request.post(`${serverUrl}/api/repo/create`, {
    data: {
      id: repoId,
      repoType: 'local_path',
      computerId: computer.id,
      localPath: `/tmp/${repoId}`,
      description: `${runPrefix} repository`,
    },
  })
  expect(repoCreate.status()).toBe(200)
  const repo = await repoCreate.json()
  expect(repo).toMatchObject({ id: repoId, computerId: computer.id, repoType: 'local_path' })

  const repoList = await request.post(`${serverUrl}/api/repo/list`, { data: {} })
  expect(repoList.status()).toBe(200)
  expect((await repoList.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: repoId })]),
  )

  const repoUpdate = await request.post(`${serverUrl}/api/repo/update`, {
    data: { id: repoId, description: `${runPrefix} repository updated`, branch: 'acceptance' },
  })
  expect(repoUpdate.status()).toBe(200)
  expect(await repoUpdate.json()).toMatchObject({ id: repoId, branch: 'acceptance' })
  const repoGet = await request.post(`${serverUrl}/api/repo/get`, { data: { id: repoId } })
  expect(repoGet.status()).toBe(200)
  expect(await repoGet.json()).toMatchObject({
    id: repoId,
    description: `${runPrefix} repository updated`,
  })

  const taskCreate = await request.post(`${serverUrl}/api/task/create`, {
    data: { repoId, title: taskTitle, description: `${runPrefix} initial` },
  })
  expect(taskCreate.status()).toBe(200)
  const task = await taskCreate.json()
  expect(task).toMatchObject({ repoId, title: taskTitle, status: 'open' })

  const taskList = await request.post(`${serverUrl}/api/task/list`, { data: { repoId } })
  expect(taskList.status()).toBe(200)
  expect((await taskList.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: task.id })]),
  )

  const taskUpdate = await request.post(`${serverUrl}/api/task/update`, {
    data: { id: task.id, title: updatedTitle, description: updatedDescription },
  })
  expect(taskUpdate.status()).toBe(200)
  expect(await taskUpdate.json()).toMatchObject({ id: task.id, title: updatedTitle })
  const taskGet = await request.post(`${serverUrl}/api/task/get`, { data: { id: task.id } })
  expect(taskGet.status()).toBe(200)
  expect(await taskGet.json()).toMatchObject({
    id: task.id,
    title: updatedTitle,
    description: updatedDescription,
  })

  const commentCreate = await request.post(`${serverUrl}/api/comment/create`, {
    data: { taskId: task.id, content: comment },
  })
  expect(commentCreate.status()).toBe(200)
  expect(await commentCreate.json()).toMatchObject({ taskId: task.id, content: comment })
  const comments = await request.post(`${serverUrl}/api/comment/list`, {
    data: { taskId: task.id },
  })
  expect(comments.status()).toBe(200)
  expect((await comments.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ taskId: task.id, content: comment })]),
  )

  await page.goto(`/home/tasks/${task.id}`)
  await expect(page.getByText(comment, { exact: true })).toBeVisible()
  await page.reload()
  const commentsAfterReload = await request.post(`${serverUrl}/api/comment/list`, {
    data: { taskId: task.id },
  })
  expect(commentsAfterReload.status()).toBe(200)
  expect((await commentsAfterReload.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ taskId: task.id, content: comment })]),
  )

  const workflow = await request.post(`${serverUrl}/api/comment/create`, {
    data: { taskId: task.id, content: `${runPrefix} completed`, workflowAction: 'end' },
  })
  expect(workflow.status()).toBe(200)
  expect(await workflow.json()).toMatchObject({
    taskId: task.id,
    content: `${runPrefix} completed`,
  })
  const completed = await request.post(`${serverUrl}/api/task/get`, { data: { id: task.id } })
  expect(completed.status()).toBe(200)
  expect(await completed.json()).toMatchObject({
    id: task.id,
    status: 'closed',
    workflowStage: 'done',
  })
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

  await page.reload()
  await expect(page.getByText(updatedTitle, { exact: true })).toBeVisible()
  await expect(page.getByText(comment, { exact: true })).toBeVisible()

  const collectionCreate = await request.post(`${serverUrl}/api/collection/create`, {
    data: { name: `${runPrefix} collection`, repoIds: [repoId], order: 17 },
  })
  expect(collectionCreate.status()).toBe(200)
  const collection = await collectionCreate.json()
  expect(collection).toMatchObject({ name: `${runPrefix} collection`, repoIds: [repoId] })
  const collectionUpdate = await request.post(`${serverUrl}/api/collection/update`, {
    data: { id: collection.id, name: `${runPrefix} collection updated`, repoIds: [] },
  })
  expect(collectionUpdate.status()).toBe(200)
  expect(await collectionUpdate.json()).toMatchObject({
    id: collection.id,
    name: `${runPrefix} collection updated`,
    repoIds: [],
  })
  const collectionList = await request.post(`${serverUrl}/api/collection/list`, { data: {} })
  expect(collectionList.status()).toBe(200)
  expect((await collectionList.json()).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: collection.id, name: `${runPrefix} collection updated` }),
    ]),
  )
  await page.goto('/collections')
  await expect(page.getByText(`${runPrefix} collection updated`, { exact: true })).toBeVisible()

  const collectionDelete = await request.post(`${serverUrl}/api/collection/delete`, {
    data: { id: collection.id },
  })
  expect(collectionDelete.status()).toBe(200)
  const afterCollectionDelete = await request.post(`${serverUrl}/api/collection/list`, { data: {} })
  expect(afterCollectionDelete.status()).toBe(200)
  expect((await afterCollectionDelete.json()).items).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ id: collection.id })]),
  )

  const repoDelete = await request.post(`${serverUrl}/api/repo/delete`, { data: { id: repoId } })
  expect(repoDelete.status()).toBe(200)
  const finalRepos = await request.post(`${serverUrl}/api/repo/list`, { data: {} })
  expect(finalRepos.status()).toBe(200)
  expect((await finalRepos.json()).items).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ id: repoId })]),
  )
})
