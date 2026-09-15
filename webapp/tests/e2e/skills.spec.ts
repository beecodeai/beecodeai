import { expect, test } from './fixtures'

const description =
  '这是用于验证 description 与 Markdown 正文共享滚动区域的说明文字，滚动后不应继续固定在页面顶部。'

test('Skill description scrolls with rendered Markdown and is not duplicated in raw mode', async ({
  page,
}) => {
  await page.goto('/computers/901/skills/skill-01')

  const renderedDescription = page.getByText(description, { exact: true })
  await expect(renderedDescription).toBeVisible()
  await expect(page.getByRole('heading', { name: 'skill-01', exact: true }).last()).toBeVisible()

  const scrollArea = renderedDescription.locator('..')
  const descriptionTop = await renderedDescription.evaluate(
    (element) => element.getBoundingClientRect().top,
  )
  await scrollArea.evaluate((element) => element.scrollTo(0, element.scrollHeight))
  await expect.poll(() => scrollArea.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  await expect
    .poll(() => renderedDescription.evaluate((element) => element.getBoundingClientRect().top))
    .toBeLessThan(descriptionTop - 50)

  await page.getByRole('tab', { name: '原文' }).click()
  await expect(renderedDescription).toHaveCount(0)
  const raw = page.locator('pre')
  await expect(raw).toContainText(`description: ${description}`)
  await expect(raw).toContainText('# skill-01')
})
