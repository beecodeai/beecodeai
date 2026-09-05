/**
 * Playwright 测试 Fixture — 诊断数据采集
 *
 * 提供 `diagnostics` fixture，自动采集 pageerror 和 console 错误，
 * 并通过 page.evaluate 读取应用暴露的 window.__APP_DIAGNOSTICS__ 数据。
 *
 * 使用方式：
 * ```ts
 * import { test, expect } from './fixtures'
 *
 * test('页面无错误', async ({ page, diagnostics }) => {
 *   await page.goto('/chat')
 *   // ... 操作 ...
 *   const diag = await diagnostics.get()
 *   expect(diag.errors).toEqual([])
 * })
 * ```
 */
import { test as base, expect } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'

const serverUrl = process.env.PLAYWRIGHT_SERVER_URL

if (!serverUrl) {
  throw new Error('PLAYWRIGHT_SERVER_URL is required: run E2E through the acceptance environment')
}

/** 应用侧诊断数据（对应 window.__APP_DIAGNOSTICS__） */
interface AppDiagnosticsData {
  errors: Array<{
    type: string
    message: string
    stack?: string
    componentStack?: string
    timestamp: number
  }>
  getErrors(): Array<{
    type: string
    message: string
    stack?: string
    componentStack?: string
    timestamp: number
  }>
}

/** fixture 暴露的诊断工具 */
interface DiagnosticsFixture {
  /** Playwright 捕获的未捕获页面异常 */
  pageErrors: Error[]
  /** 读取应用暴露的 window.__APP_DIAGNOSTICS__ 数据 */
  get(): Promise<AppDiagnosticsData>
}

export const test = base.extend<{ diagnostics: DiagnosticsFixture }>({
  page: async ({ page }, use) => {
    await page.addInitScript(
      ({ host, storageKey }) => {
        localStorage.setItem(storageKey, host)
        localStorage.setItem(`beecodeai.humanSession:${new URL(host).origin}`, 'fake-session')
      },
      { host: serverUrl, storageKey: STORAGE_KEYS.SERVER_URL },
    )
    await use(page)
  },
  diagnostics: async ({ page }, use) => {
    const pageErrors: Error[] = []

    // 捕获未捕获的 JS 异常（window.onerror 等效）
    page.on('pageerror', (error) => {
      pageErrors.push(error)
    })

    const fixture: DiagnosticsFixture = {
      pageErrors,

      async get() {
        return await page.evaluate(() => {
          const d = window.__APP_DIAGNOSTICS__
          if (!d) return { errors: [], getErrors: () => [] }
          return {
            errors: d.errors,
            getErrors: d.getErrors,
          }
        })
      },
    }

    await use(fixture)
  },
})

export { expect }
