import type { Page } from '@playwright/test'
import { expect, test } from './fixtures'

// 任务对话页是手机端主场景，按 390×844 截证据
test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })

const EDITOR = '[contenteditable="true"][data-placeholder="输入评论..."]'

async function openTask(page: Page, taskId: number) {
  await page.evaluate((id) => {
    history.pushState({}, '', `/home/tasks/${id}`)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }, taskId)
  const editor = page.locator(EDITOR)
  await expect(editor).toBeVisible({ timeout: 30_000 })
  return editor
}

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/task-session`)
})

test('任务对话草稿：刷新恢复、换任务不串、发送成功清空', async ({ page }, testInfo) => {
  await page.goto('/')
  const editor = await openTask(page, 31)

  await editor.click()
  await page.keyboard.type('任务对话草稿')
  await expect(editor).toContainText('任务对话草稿')

  // 刷新：内容恢复
  await page.reload()
  await expect(editor).toContainText('任务对话草稿')
  await page.screenshot({ path: testInfo.outputPath('draft-restored.png') })

  // 换到另一个任务：不显示任务 31 的草稿
  await openTask(page, 32)
  await expect(editor).not.toContainText('任务对话草稿')
  await editor.click()
  await page.keyboard.type('任务 32 草稿')
  await expect(editor).toContainText('任务 32 草稿')

  // 回到任务 31：自己的草稿还在
  await openTask(page, 31)
  await expect(editor).toContainText('任务对话草稿')

  // 发送成功：只清任务 31，任务 32 的草稿保留
  await page.getByRole('button', { name: '发送（Ctrl/⌘Enter）' }).click()
  await expect(editor).not.toContainText('任务对话草稿')

  const stored = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) => name.startsWith('beecodeai:taskDrafts:'))
    if (!key) return null
    const raw = localStorage.getItem(key)
    if (!raw) return null
    return JSON.parse(raw) as {
      state: { drafts: Record<string, { text: string }> }
    }
  })
  expect(stored?.state.drafts['31']).toBeUndefined()
  expect(stored?.state.drafts['32']?.text).toBe('任务 32 草稿')

  // 再刷新：已发送的草稿不会复活
  await page.reload()
  await expect(editor).not.toContainText('任务对话草稿')
  await openTask(page, 32)
  await expect(editor).toContainText('任务 32 草稿')
})
