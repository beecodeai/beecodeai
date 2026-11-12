import { anchorComputer, expect, expectMutation, rpc, test, webappUrl } from './fixtures'

interface AgentWireBody {
  id: number
  providerId: number | null
  builtinModel: string
  modelId: string | null
  modelApi: string | null
  reasoningEffort: string | null
  runtimeType: string
}

test('内置默认模型：非 CodeBuddy 引擎只暴露默认模型并隐藏接口协议/推理强度', async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(60_000)
  await page.setViewportSize({ width: 390, height: 844 })

  // 环境里还有离线的「管理员电脑」；本用例必须用 setup 阶段创建的在线电脑。
  const computer = await anchorComputer(request)

  await page.goto('/agents/create')
  await page.getByRole('button', { name: '选择电脑' }).click()
  await page.getByRole('button', { name: computer!.name, exact: true }).click()
  await page.getByPlaceholder('例如：代码助手').fill(`内置模型 ${Date.now()}`)

  const modelOptionsPromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/agent/modelOptions`,
  )
  await page.getByRole('button', { name: '选择编程引擎' }).click()
  await page.getByText('Claude Code', { exact: true }).click()
  const modelOptions = await (await modelOptionsPromise).json()
  // 非 CodeBuddy 引擎只能用自身默认模型；本机配置的具体模型不进入可选值。
  expect(modelOptions.builtinModels).toMatchObject({
    supported: true,
    items: [{ value: '', displayName: '默认模型' }],
  })

  await page.getByRole('button', { name: '选择模型' }).click()
  await page.getByRole('button', { name: '内置模型', exact: true }).click()
  await page.getByText('默认模型', { exact: true }).first().click()
  await page.waitForTimeout(300)
  await expect(page.getByText('接口协议', { exact: true })).toHaveCount(0)
  await expect(page.getByText('推理强度', { exact: true })).toHaveCount(0)
  await testInfo.attach('builtin-model-claude', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })

  const createResponse = await expectMutation(page, 'agent/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  const createBody = createResponse.request().postDataJSON()
  expect(createBody).not.toHaveProperty('providerId')
  expect(createBody).toMatchObject({
    builtinModel: '',
    modelId: null,
    modelApi: null,
    reasoningEffort: null,
    runtimeType: 'claude',
  })
  const created = (await createResponse.json()) as AgentWireBody
  expect(created).toMatchObject({ providerId: null, builtinModel: '', reasoningEffort: null })
  await rpc(request, 'agent/delete', { id: created.id })
})
