import { expect, test } from './fixtures'

// 草稿与返回提示是手机端主场景，按 390×844 截证据
test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })

test('创建任务草稿：刷新恢复，返回可保留/不保留/遮罩取消，创建成功清草稿', async ({
  page,
}, testInfo) => {
  await page.goto('/home/tasks/create')
  const titleInput = page.getByPlaceholder('输入任务标题...')
  await expect(titleInput).toBeVisible({ timeout: 30_000 })

  await titleInput.fill('草稿标题')
  const editor = page.locator('[contenteditable="true"]').first()
  await editor.click()
  await page.keyboard.type('草稿描述')
  await expect(editor).toContainText('草稿描述')

  // 刷新：内容恢复
  await page.reload()
  await expect(page.getByPlaceholder('输入任务标题...')).toHaveValue('草稿标题')
  await expect(page.locator('[contenteditable="true"]').first()).toContainText('草稿描述')
  await page.screenshot({ path: testInfo.outputPath('draft-restored.png') })

  // 返回 → 遮罩取消：留下，内容还在
  await page.getByRole('button', { name: '返回' }).click()
  await expect(page.getByText('保留当前内容？')).toBeVisible()
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('draft-leave-prompt.png') })
  await page.mouse.click(195, 120)
  await expect(page.getByText('保留当前内容？')).toBeHidden()
  await expect(page.getByPlaceholder('输入任务标题...')).toHaveValue('草稿标题')

  // 返回 → 不保留：草稿键删除
  await page.getByRole('button', { name: '返回' }).click()
  await page.getByRole('button', { name: '不保留', exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.keys(localStorage).some((key) => key.startsWith('beecodeai:createTaskDraft:')),
      ),
    )
    .toBe(false)

  // 重新进入：空表单
  await page.goto('/home/tasks/create')
  await expect(page.getByPlaceholder('输入任务标题...')).toHaveValue('')

  // 返回 → 保留：草稿保持，重进恢复
  await page.getByPlaceholder('输入任务标题...').fill('保留的标题')
  await page.getByRole('button', { name: '返回' }).click()
  await page.getByRole('button', { name: '保留', exact: true }).click()
  await page.goto('/home/tasks/create')
  await expect(page.getByPlaceholder('输入任务标题...')).toHaveValue('保留的标题')

  // 创建成功：草稿先清再跳，重进为空
  await page.getByRole('button', { name: '创建任务', exact: true }).click()
  await page.waitForURL(/\/home\/tasks\/\d+$/)
  await page.goto('/home/tasks/create')
  await expect(page.getByPlaceholder('输入任务标题...')).toHaveValue('')
})

test('创建成功后系统返回落到首页，不回到创建页', async ({ page }, testInfo) => {
  // 从首页真实入口进入创建页：直接 goto 创建页会多出历史项，掩盖返回路径
  await page.goto('/home')
  await page.getByRole('button', { name: '创建任务' }).first().click()
  await expect(page).toHaveURL(/\/home\/tasks\/create$/)
  const titleInput = page.getByPlaceholder('输入任务标题...')
  await expect(titleInput).toBeVisible({ timeout: 30_000 })
  await titleInput.fill('返回路径任务')

  await page.getByRole('button', { name: '创建任务', exact: true }).click()
  await page.waitForURL(/\/home\/tasks\/\d+$/)

  // 系统返回（与 Android 硬件返回同一条 history.back 路径）应回到首页而不是创建页
  await page.goBack()
  await expect(page).toHaveURL(/\/home$/)
  await expect(page.getByPlaceholder('输入任务标题...')).toBeHidden()
  await page.screenshot({ path: testInfo.outputPath('created-back-home.png') })
})
