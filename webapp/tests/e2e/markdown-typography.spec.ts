import { expect, test } from '@playwright/test'

test('Markdown headings keep a visible hierarchy after the global reset', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' })

  const styles = await page.evaluate(() => {
    document.body.innerHTML = `
      <article class="markdown-body prose prose-base max-w-none prose-headings:font-semibold prose-h1:text-2xl prose-h2:text-xl prose-h3:text-lg prose-h4:text-base">
        <h1>H1</h1><p>Body</p><h2>H2</h2><p>Body</p><h3>H3</h3><p>Body</p><h6>H6</h6><p>Body</p>
      </article>`

    function read(selector: string) {
      const style = getComputedStyle(document.querySelector(selector)!)
      return {
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        marginTop: style.marginTop,
        marginBottom: style.marginBottom,
      }
    }

    return { h1: read('h1'), h2: read('h2'), h3: read('h3'), h6: read('h6') }
  })

  expect(styles.h1.fontSize).toBe('24px')
  expect(styles.h2.fontSize).toBe('20px')
  expect(styles.h3.fontSize).toBe('18px')
  expect(styles.h6.fontSize).toBe('14px')
  expect(styles.h1.fontWeight).toBe('600')
  expect(Number.parseFloat(styles.h6.marginTop)).toBeGreaterThan(0)
  expect(Number.parseFloat(styles.h6.marginBottom)).toBeGreaterThan(0)
})

test('wide display formulas scroll locally without widening a mobile page', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 })
  await page.goto('/', { waitUntil: 'domcontentloaded' })

  const layout = await page.evaluate(() => {
    document.body.innerHTML = `
      <article class="markdown-body prose max-w-none min-w-0 overflow-hidden" style="width: 294px">
        <span class="katex-display">
          <span class="katex"><span class="katex-html" style="display: inline-block; width: 600px">formula</span></span>
        </span>
      </article>`

    const display = document.querySelector<HTMLElement>('.katex-display')!
    const katex = document.querySelector<HTMLElement>('.katex')!
    return {
      displayClientWidth: display.clientWidth,
      displayScrollWidth: display.scrollWidth,
      displayOverflowX: getComputedStyle(display).overflowX,
      pageClientWidth: document.documentElement.clientWidth,
      pageScrollWidth: document.documentElement.scrollWidth,
      katexFontFamily: getComputedStyle(katex).fontFamily,
    }
  })

  expect(layout.displayScrollWidth).toBeGreaterThan(layout.displayClientWidth)
  expect(layout.displayOverflowX).toBe('auto')
  expect(layout.pageScrollWidth).toBe(layout.pageClientWidth)
  expect(layout.katexFontFamily).toContain('KaTeX_Main')
})
