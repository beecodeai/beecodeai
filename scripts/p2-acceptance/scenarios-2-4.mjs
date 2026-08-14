import assert from 'node:assert/strict'


function parseCliFailure(error) {
  const stderr = error?.result?.stderr?.trim()
  if (!stderr) throw error
  return JSON.parse(stderr.split(/\r?\n/).at(-1))
}

async function openProfile(page) {
  const home = page.getByRole('button', { name: '进入首页' })
  if (await home.isVisible().catch(() => false)) await home.click()
  await page.getByRole('button', { name: '我的' }).click()
}

export async function reloadCollectionDetail(page, collectionId) {
  const expectedPath = `/collections/${collectionId}`
  const origin = new URL(page.url()).origin
  assert.equal(new URL(page.url()).pathname, expectedPath)
  const assets = []
  const onResponse = (response) => {
    const resourceType = response.request().resourceType()
    if (!['script', 'stylesheet'].includes(resourceType)) return
    const url = new URL(response.url())
    if (url.origin !== origin) return
    assets.push({ path: url.pathname, status: response.status() })
  }
  const reloadRoute = async (route) => {
    const request = route.request()
    const headers = { ...request.headers() }
    if (
      new URL(request.url()).origin === origin &&
      ['document', 'script', 'stylesheet'].includes(request.resourceType())
    ) {
      delete headers['if-none-match']
      delete headers['if-modified-since']
    }
    await route.continue({ headers })
  }
  await page.route('**/*', reloadRoute)
  page.on('response', onResponse)
  let documentResponse
  try {
    documentResponse = await page.reload()
  } finally {
    page.off('response', onResponse)
    await page.unroute('**/*', reloadRoute)
  }
  assert(documentResponse)
  assert.equal(documentResponse.status(), 200)
  assert(assets.length > 0)
  for (const asset of assets) assert.equal(asset.status, 200, `${asset.path} returned ${asset.status}`)
  return { path: expectedPath, documentStatus: documentResponse.status(), assets }
}

export async function scenario2(env) {
  const { rpc } = env
  const started = Date.now()
  const { page, computerId } = env
  const consoleEntries = []
  let consolePhase = 'normal'
  const onConsole = (message) => {
    if (message.type() === 'warning' || message.type() === 'error') {
      consoleEntries.push({ phase: consolePhase, type: message.type(), text: message.text() })
    }
  }
  page.on('console', onConsole)
  const resourceApi = (await rpc('computer/resource', { computerId })).body
  const runtimeApi = (await rpc('computer/runtimeInfo', { computerId })).body
  const resourceCli = await env.cli(['daemon', 'resource'])
  const runtimeCli = await env.cli(['runtime', 'info'])
  const resourceFacts = (value) => ({
    isolation: value.isolation,
    fallbackReason: value.fallbackReason,
    limits: value.guard.limits,
    diskPath: value.disk.path,
    activeSessionCount: value.activeSessionCount,
    sessionIds: value.sessions.map((item) => item.sessionId),
    heavyNames: value.heavyWorkloads.map((item) => item.name),
  })
  assert.deepEqual(resourceFacts(resourceCli), resourceFacts(resourceApi))
  assert.deepEqual(runtimeCli, runtimeApi)

  await page.getByRole('heading', { name: '电脑' }).waitFor()
  await page.getByRole('button', { name: /ST6 acceptance computer/ }).click()
  await page.getByRole('heading', { name: 'ST6 acceptance computer' }).waitFor()
  await page.getByText('实时资源', { exact: true }).waitFor()
  await page.getByText('Runtime 信息', { exact: true }).waitFor()
  await page.getByRole('button', { name: '重试实时资源' }).click()
  await page.getByRole('button', { name: '重试 Runtime 信息' }).click()
  await page.getByText(`活跃会话 ${resourceApi.activeSessionCount}`, { exact: true }).waitFor()
  for (const runtime of runtimeApi.items) await page.getByText(runtime.name, { exact: true }).waitFor()

  await page.getByRole('button', { name: '返回' }).click()
  await openProfile(page)
  await page.getByText('用量分析', { exact: true }).click()
  await page.getByRole('heading', { name: '用量分析' }).waitFor()
  await page.getByRole('button', { name: '选择电脑' }).click()
  const initialUsageResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/usage/generate') &&
      response.request().postDataJSON()?.days === 7,
  )
  await page.getByText('ST6 acceptance computer', { exact: true }).last().click()
  assert.equal((await initialUsageResponse).status(), 200)
  const usage = {}
  const usageFacts = ({ generatedAt: _generatedAt, durationMs: _durationMs, ...value }) => value
  for (const days of [7, 14, 30]) {
    await page.getByRole('button', { name: `${days} 天` }).click()
    const uiResponsePromise = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/usage/generate') &&
        response.request().postDataJSON()?.days === days,
    )
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    const uiResponse = await uiResponsePromise
    assert.equal(uiResponse.status(), 200)
    const ui = await uiResponse.json()
    const api = (await rpc('usage/generate', { computerId, days })).body
    const cli = await env.cli(['usage', '--days', String(days)])
    assert.deepEqual(usageFacts(ui), usageFacts(api))
    assert.deepEqual(usageFacts(cli), usageFacts(api))
    usage[days] = { generatedAt: ui.generatedAt, sources: ui.sources.length }
    await page.getByText('来源概览', { exact: true }).waitFor()
    await page.getByText('每日用量', { exact: true }).waitFor()
    await page.getByText('模型', { exact: true }).waitFor()
  }

  const builtinRuntime = runtimeApi.items.find(
    (runtime) => runtime.type === 'codebuddy' && runtime.registered,
  )
  assert(builtinRuntime, 'registered CodeBuddy runtime is required for builtin model acceptance')
  const modelApi = (
    await rpc('runtime/listModels', { computerId, runtimeType: builtinRuntime.type })
  ).body
  const modelCli = await env.cli([
    'runtime',
    'list-models',
    '--runtime-type',
    builtinRuntime.type,
  ])
  assert.deepEqual(modelCli, modelApi)
  assert.equal(modelApi.supported, true)
  assert.equal(modelApi.loggedIn, true)
  assert(modelApi.items.length > 0)

  await page.getByRole('button', { name: '返回' }).click()
  await page.getByText('我的', { exact: true }).first().waitFor()
  await page.getByText('Agent', { exact: true }).click()
  await page.getByRole('heading', { name: 'Agent' }).waitFor()
  await page.getByRole('button', { name: '创建 Agent' }).click()
  await page.getByRole('heading', { name: '创建 Agent' }).waitFor()
  await page.getByRole('button', { name: '选择 Computer' }).click()
  await page.getByText('ST6 acceptance computer', { exact: true }).last().click()
  await page.getByRole('button', { name: '选择 Runtime' }).click()
  await page.getByText(builtinRuntime.name, { exact: true }).click()
  await page.getByRole('button', { name: '选择模型' }).click()
  await page.getByRole('button', { name: '内置模型' }).click()
  for (const model of modelApi.items) {
    await page.getByText(model.displayName, { exact: true }).waitFor()
  }
  await page.getByText(modelApi.items[0].displayName, { exact: true }).click()

  await page.getByRole('button', { name: '返回' }).click()
  await page.getByRole('heading', { name: 'Agent' }).waitFor()
  await page.getByRole('button', { name: '返回' }).click()
  await page.getByText('我的', { exact: true }).first().waitFor()
  await page.getByText('电脑', { exact: true }).click()
  await page.getByRole('heading', { name: '电脑' }).waitFor()
  await page.getByRole('button', { name: /ST6 acceptance computer/ }).click()
  await page.getByRole('heading', { name: 'ST6 acceptance computer' }).waitFor()

  consolePhase = 'controlled-timeout'
  process.kill(env.daemon.pid, 'SIGSTOP')
  let timeoutEvidence
  try {
    const uiTimeoutResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/computer/resource') &&
        response.request().postDataJSON()?.computerId === computerId,
    )
    await page.getByRole('button', { name: '重试实时资源' }).click()
    const response = await uiTimeoutResponse
    const body = await response.json()
    assert.equal(response.status(), 504)
    assert.equal(body.code, 'OutcomeUnknown')
    await page
      .getByRole('heading', { name: '实时资源' })
      .locator('xpath=ancestor::section')
      .getByText('操作结果未知，已重新读取中心事实，请确认后再操作', { exact: true })
      .waitFor()

    let cliFailure
    try {
      await env.cli(['daemon', 'resource'])
      assert.fail('daemon resource CLI unexpectedly succeeded while Daemon was stopped')
    } catch (error) {
      cliFailure = parseCliFailure(error)
    }
    assert.equal(cliFailure.code, 'OutcomeUnknown')
    timeoutEvidence = { requestId: response.headers()['x-request-id'], code: body.code }
  } finally {
    process.kill(env.daemon.pid, 'SIGCONT')
  }

  consolePhase = 'recovery'
  const recoveredResourceResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/computer/resource') &&
      response.request().postDataJSON()?.computerId === computerId,
  )
  await page.getByRole('button', { name: '重试实时资源' }).click()
  assert.equal((await recoveredResourceResponse).status(), 200)
  const recoveredRuntimeResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/computer/runtimeInfo') &&
      response.request().postDataJSON()?.computerId === computerId,
  )
  await page.getByRole('button', { name: '重试 Runtime 信息' }).click()
  assert.equal((await recoveredRuntimeResponse).status(), 200)
  assert.deepEqual(resourceFacts(await env.cli(['daemon', 'resource'])), resourceFacts(resourceApi))
  assert.deepEqual(await env.cli(['runtime', 'info']), runtimeApi)

  await page.waitForTimeout(50)
  page.off('console', onConsole)
  const controlledConsole = consoleEntries.filter(
    (entry) => entry.phase === 'controlled-timeout' && /status of 504|504 \(Gateway Timeout\)/.test(entry.text),
  )
  const unexpectedConsole = consoleEntries.filter((entry) => !controlledConsole.includes(entry))
  assert.deepEqual(unexpectedConsole, [])

  return {
    id: 2,
    name: 'resource/runtimeInfo/runtime models/usage',
    ok: true,
    durationMs: Date.now() - started,
    productPath: 'Webapp → Server → Daemon plus compiled CLI',
    assertions: [
      'Computer detail rendered live resource and Runtime info from visible controls',
      'compiled CLI resource/runtime info matched Server responses',
      'Usage 7/14/30 was generated from visible controls and matched compiled CLI',
      'Agent create visible pickers showed the same non-empty builtin models as Server and CLI',
      'SIGSTOP produced visible UI and CLI OutcomeUnknown, then the same page recovered after SIGCONT',
    ],
    evidence: {
      isolation: resourceApi.isolation,
      runtimeCount: runtimeApi.items.length,
      modelCount: modelApi.items.length,
      usage,
      timeout: timeoutEvidence,
      consoleDiagnostics: { controlled504: controlledConsole, unexpected: unexpectedConsole },
    },
    cleanup: { ok: true },
  }
}

export async function scenario4(env, runId) {
  const { rpc } = env
  const started = Date.now()
  const { page } = env
  const repos = [`st6-r1-${runId}`, `st6-r2-${runId}`]
  const createRepo = (id) =>
    rpc('repo/create', {
      id,
      repoType: 'git',
      gitUrl: `https://github.com/example/${id}.git`,
      branch: 'main',
    })
  const selectVisibleRepo = async (id) => {
    const label = page.getByText(id, { exact: true })
    await label.click()
    const checkbox = label.locator('..').locator('..').locator('[role="checkbox"]')
    assert.equal(await checkbox.getAttribute('data-state'), 'checked')
  }
  for (const id of repos) await createRepo(id)

  await page.getByRole('button', { name: '返回' }).click()
  await openProfile(page)
  await page.getByText('清单', { exact: true }).click()
  await page.getByRole('heading', { name: '清单' }).waitFor()
  await page.getByRole('button', { name: '创建清单' }).click()
  await page.getByRole('heading', { name: '创建清单' }).waitFor()
  const name = `ST6 collection ${runId}`
  await page.getByPlaceholder('我的清单').fill(name)
  for (const repo of repos) await selectVisibleRepo(repo)
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await page.getByText('清单已创建', { exact: true }).waitFor()
  await page.getByText(name, { exact: true }).waitFor()
  await page.getByText('2 个代码库', { exact: true }).waitFor()

  const list = await env.cli(['collection', 'list'])
  const created = list.items.find((item) => item.name === name)
  assert(created)
  assert.deepEqual(created.repoIds, repos)
  const detail = await env.cli(['collection', 'get', '--id', String(created.id)])
  assert.equal(detail.name, name)

  await page.getByRole('button', { name }).click()
  await page.getByPlaceholder('清单名称').waitFor()
  const reloads = []
  const cliName = `${name} cli`
  await env.cli([
    'collection',
    'update',
    '--id',
    String(created.id),
    '--name',
    cliName,
    '--repo-ids',
    repos[0],
    '--order',
    '7',
  ])
  reloads.push(await reloadCollectionDetail(page, created.id))
  await page.getByPlaceholder('清单名称').waitFor()
  assert.equal(await page.getByPlaceholder('清单名称').inputValue(), cliName)
  assert.equal(
    await page
      .getByText(repos[0], { exact: true })
      .locator('..')
      .locator('..')
      .locator('[role="checkbox"]')
      .getAttribute('data-state'),
    'checked',
  )
  const uiName = `${name} ui`
  await page.getByPlaceholder('清单名称').fill(uiName)
  await selectVisibleRepo(repos[1])
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('保存成功', { exact: true }).waitFor()
  await page.getByText(uiName, { exact: true }).waitFor()
  const afterUi = await env.cli(['collection', 'get', '--id', String(created.id)])
  assert.equal(afterUi.name, uiName)
  assert.equal(afterUi.order, 7)
  assert.deepEqual(afterUi.repoIds, repos)

  await assert.rejects(rpc('repo/delete', { id: repos[0] }))
  assert.deepEqual(
    (await env.cli(['collection', 'get', '--id', String(created.id)])).repoIds,
    repos,
  )

  const staleUpdateRepo = `st6-stale-update-${runId}`
  await createRepo(staleUpdateRepo)
  await page.getByRole('button', { name: uiName }).click()
  await page.getByPlaceholder('清单名称').waitFor()
  reloads.push(await reloadCollectionDetail(page, created.id))
  await page.getByPlaceholder('清单名称').waitFor()
  await selectVisibleRepo(staleUpdateRepo)
  await rpc('repo/delete', { id: staleUpdateRepo })
  const rejectedUpdateName = `${uiName} rejected`
  await page.getByPlaceholder('清单名称').fill(rejectedUpdateName)
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText(new RegExp(staleUpdateRepo)).waitFor()
  assert.equal(await page.getByPlaceholder('清单名称').inputValue(), rejectedUpdateName)
  reloads.push(await reloadCollectionDetail(page, created.id))
  assert.equal(await page.getByPlaceholder('清单名称').inputValue(), uiName)
  const afterRejectedUpdate = await env.cli([
    'collection',
    'get',
    '--id',
    String(created.id),
  ])
  assert.equal(afterRejectedUpdate.name, uiName)
  assert.deepEqual(afterRejectedUpdate.repoIds, repos)

  const staleCreateRepo = `st6-stale-create-${runId}`
  await createRepo(staleCreateRepo)
  await page.getByRole('button', { name: '返回' }).click()
  await page.getByRole('button', { name: '创建清单' }).click()
  await page.getByRole('heading', { name: '创建清单' }).waitFor()
  const rejectedCreateName = `ST6 rejected ${runId}`
  await page.getByPlaceholder('我的清单').fill(rejectedCreateName)
  await selectVisibleRepo(staleCreateRepo)
  await rpc('repo/delete', { id: staleCreateRepo })
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await page.getByText(new RegExp(staleCreateRepo)).waitFor()
  await page.getByRole('heading', { name: '创建清单' }).waitFor()
  const afterRejectedCreate = await env.cli(['collection', 'list'])
  assert.equal(afterRejectedCreate.items.some((item) => item.name === rejectedCreateName), false)

  await page.getByRole('button', { name: '返回' }).click()
  await page.getByRole('button', { name: uiName }).click()
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: '删除清单' }).click()
  await page.getByText('清单已删除', { exact: true }).waitFor()
  await page.getByRole('heading', { name: '清单' }).waitFor()
  await page.getByText(uiName, { exact: true }).waitFor({ state: 'detached' })
  await assert.rejects(env.cli(['collection', 'get', '--id', String(created.id)]))
  for (const repo of repos) await rpc('repo/delete', { id: repo })

  return {
    id: 4,
    name: 'Collection CRUD and repo references',
    ok: true,
    durationMs: Date.now() - started,
    productPath: 'Webapp visible CRUD ↔ Server ↔ compiled CLI',
    assertions: [
      'UI created a two-repository Collection and CLI read the same object',
      'CLI update was visible after real page reload and UI update was visible to CLI',
      'Stale UI create/update repo references failed atomically with visible errors',
      'Referenced Repo deletion was protected until UI deleted the Collection',
    ],
    evidence: { collectionId: created.id, repoIds: repos, reloads },
    cleanup: { ok: true },
  }
}
