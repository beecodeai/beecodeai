import { type APIRequestContext, test as base, expect, type Page } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'

const serverUrl = process.env.PLAYWRIGHT_SERVER_URL
const runPrefix = process.env.ST5_RUN_PREFIX
if (!serverUrl || !runPrefix) throw new Error('real E2E environment variables are required')

export const test = base.extend({
  page: async ({ page }, use) => {
    await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [
      STORAGE_KEYS.SERVER_URL,
      serverUrl,
    ] as const)
    await use(page)
  },
})

export { expect, runPrefix, serverUrl }

export async function rpc<T>(request: APIRequestContext, method: string, body = {}): Promise<T> {
  const response = await request.post(`${serverUrl}/api/${method}`, {
    data: body,
  })
  expect(response.status(), `${method} failed: ${await response.text()}`).toBe(200)
  return (await response.json()) as T
}

export async function anchorComputer(request: APIRequestContext) {
  const result = await rpc<{
    items: Array<{ id: string; displayName: string; deletedAt: number | null }>
  }>(request, 'computer/list')
  const anchor = result.items.find(
    (computer) => computer.displayName === `${runPrefix}-computer` && computer.deletedAt === null,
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

export async function expectMutationBody(
  page: Page,
  method: string,
  operation: () => Promise<void>,
) {
  const response = await expectMutation(page, method, operation)
  const body = await response.json()
  return { body, response }
}
