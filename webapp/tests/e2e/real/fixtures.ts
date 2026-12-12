import { type APIRequestContext, test as base, expect, type Page } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'

const serverUrl = process.env.PLAYWRIGHT_SERVER_URL
// 浏览器侧统一走验收 Web 的同源代理（与生产同源一致）；serverUrl 只给 direct API 请求上下文用。
const webappUrl = process.env.PLAYWRIGHT_BASE_URL
const runPrefix = process.env.ST5_RUN_PREFIX
export const humanAccount = process.env.ST5_HUMAN_ACCOUNT
const humanPassword = process.env.ST5_HUMAN_PASSWORD
if (!serverUrl || !webappUrl || !runPrefix || !humanAccount || !humanPassword)
  throw new Error('real E2E environment variables are required')

let humanToken = ''
let humanUserId = 0

export const test = base.extend({
  page: async ({ page, request }, use) => {
    const login = await request.post(`${serverUrl}/api/auth/login`, {
      data: { account: humanAccount, password: humanPassword },
    })
    expect(login.status(), `auth/login failed: ${await login.text()}`).toBe(200)
    const session = (await login.json()) as { token: string; user: { id: number } }
    humanToken = session.token
    humanUserId = session.user.id
    await page.addInitScript(
      ([serverKey, sessionKey, origin, token]) => {
        localStorage.setItem(serverKey, origin)
        localStorage.setItem(sessionKey, token)
      },
      [
        STORAGE_KEYS.SERVER_URL,
        `beecodeai.humanSession:${new URL(webappUrl).origin}`,
        webappUrl,
        humanToken,
      ] as const,
    )
    await use(page)
  },
})

export { expect, runPrefix, serverUrl, webappUrl }

export function currentHumanToken() {
  if (!humanToken) throw new Error('Human Session has not been established')
  return humanToken
}

export function currentHumanUserId() {
  if (!humanUserId) throw new Error('Human Session has not been established')
  return humanUserId
}

export function postRpc(request: APIRequestContext, method: string, body = {}) {
  return request.post(`${serverUrl}/api/${method}`, {
    data: body,
    headers: { Authorization: `Bearer ${humanToken}` },
  })
}

export async function rpc<T>(request: APIRequestContext, method: string, body = {}): Promise<T> {
  const response = await postRpc(request, method, body)
  expect(response.status(), `${method} failed: ${await response.text()}`).toBe(200)
  return (await response.json()) as T
}

export async function anchorComputer(request: APIRequestContext) {
  const result = await rpc<{
    items: Array<{ id: number; name: string; deletedAt: number | null }>
  }>(request, 'computer/list')
  const anchor = result.items.find(
    (computer) => computer.name === `${runPrefix}-computer` && computer.deletedAt === null,
  )
  expect(
    anchor,
    '00-setup-computer.spec.ts did not create the anchor Computer; run the setup phase first',
  ).toBeTruthy()
  return anchor!
}

/** 代码库与任务都归团队：用例自带本轮团队，不依赖其它用例留下的团队，也不依赖首页默认团队。 */
export async function createTeam(request: APIRequestContext, label: string) {
  return rpc<{ id: number; name: string }>(request, 'team/create', {
    name: `${runPrefix} ${label}`,
  })
}

/**
 * 打开新建任务弹层。建任务已从独立路由 /home/tasks/create 改成 /home 上的弹层
 * （旧路由现在重定向回 /home），用例必须从入口打开，不能直接 goto。
 */
export async function openCreateTaskDialog(page: Page) {
  await page.goto('/home')
  await page.getByRole('button', { name: '新建任务 (C)' }).click()
  // 创建任务只有一段正文（标题取首行），等正文编辑器比等 role=dialog 稳定。
  await expect(
    page.locator('[contenteditable="true"][data-placeholder="输入任务描述"]'),
  ).toBeVisible()
}

/** 在创建任务层写正文并提交；标题由首行派生，返回值里的 description 是输入原文。 */
export async function submitCreateTask(page: Page, text: string) {
  await page.locator('[contenteditable="true"][data-placeholder="输入任务描述"]').fill(text)
  return expectMutation(page, 'task/create', async () => {
    await page.getByRole('button', { name: '创建（Ctrl/⌘Enter）' }).click()
  })
}

/** 建任务页按团队选：目标团队在平铺胶囊里直接点，否则从「更多…」进团队选择器。 */
export async function selectTaskTeam(page: Page, teamName: string) {
  const chip = page.getByRole('button', { name: teamName, exact: true })
  const more = page.getByRole('button', { name: '更多…', exact: true })
  await expect(chip.or(more).first()).toBeVisible()
  if ((await chip.count()) > 0) {
    await chip.first().click()
    return
  }
  await more.click()
  // 桌面选择器贴住「更多…」展开成浮层，没有可访问名称；按选项自身的 data-picker-id 定位。
  await page.locator('[data-picker-id]').filter({ hasText: teamName }).first().click()
}

export async function expectMutation(page: Page, method: string, operation: () => Promise<void>) {
  const responsePromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/${method}`,
  )
  await operation()
  const response = await responsePromise
  expect(response.status(), `${method} returned ${response.status()}`).toBe(200)
  return response
}
