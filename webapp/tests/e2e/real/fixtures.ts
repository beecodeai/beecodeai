import { type APIRequestContext, test as base, expect, type Page } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'

const serverUrl = process.env.PLAYWRIGHT_SERVER_URL
const runPrefix = process.env.ST5_RUN_PREFIX
export const humanEmail = process.env.ST5_HUMAN_EMAIL
const humanPassword = process.env.ST5_HUMAN_PASSWORD
if (!serverUrl || !runPrefix || !humanEmail || !humanPassword)
  throw new Error('real E2E environment variables are required')

let humanToken = ''

export const test = base.extend({
  page: async ({ page, request }, use) => {
    const login = await request.post(`${serverUrl}/api/auth/login`, {
      data: { email: humanEmail, password: humanPassword },
    })
    expect(login.status(), `auth/login failed: ${await login.text()}`).toBe(200)
    humanToken = ((await login.json()) as { token: string }).token
    await page.addInitScript(
      ([serverKey, sessionKey, origin, token]) => {
        localStorage.setItem(serverKey, origin)
        localStorage.setItem(sessionKey, token)
      },
      [
        STORAGE_KEYS.SERVER_URL,
        `beecodeai.humanSession:${new URL(serverUrl).origin}`,
        serverUrl,
        humanToken,
      ] as const,
    )
    await use(page)
  },
})

export { expect, runPrefix, serverUrl }

export function currentHumanToken() {
  if (!humanToken) throw new Error('Human Session has not been established')
  return humanToken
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
  expect(anchor, 'setup spec did not create the anchor Computer').toBeTruthy()
  return anchor!
}

export async function expectMutation(page: Page, method: string, operation: () => Promise<void>) {
  const responsePromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/${method}`,
  )
  await operation()
  const response = await responsePromise
  expect(response.status(), `${method} returned ${response.status()}`).toBe(200)
  return response
}
