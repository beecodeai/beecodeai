import type { Page } from '@playwright/test'
import { createTeam, currentHumanToken, expect, rpc, runPrefix, serverUrl, test } from './fixtures'

/**
 * 构造最小可渲染的多页 PDF（避免向仓库提交二进制 fixture）。
 * 无内容流，页面为空白，但页数/尺寸真实，足以驱动 viewer 的分页与缩放。
 */
function buildTestPdf(pageCount = 2): Buffer {
  const kids = Array.from({ length: pageCount }, (_, index) => `${3 + index * 2} 0 R`).join(' ')
  const bodies: Record<number, string> = {
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`,
  }
  for (let index = 0; index < pageCount; index++) {
    const pageObject = 3 + index * 2
    bodies[pageObject] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << >> /Contents ${pageObject + 1} 0 R >>`
    bodies[pageObject + 1] = '<< /Length 0 >>\nstream\n\nendstream'
  }
  const maxObject = 2 + pageCount * 2
  let output = '%PDF-1.4\n'
  const offsets: number[] = []
  for (let object = 1; object <= maxObject; object++) {
    offsets[object] = Buffer.byteLength(output, 'latin1')
    output += `${object} 0 obj\n${bodies[object]}\nendobj\n`
  }
  const xrefOffset = Buffer.byteLength(output, 'latin1')
  output += `xref\n0 ${maxObject + 1}\n0000000000 65535 f \n`
  for (let object = 1; object <= maxObject; object++) {
    output += `${String(offsets[object]).padStart(10, '0')} 00000 n \n`
  }
  output += `trailer\n<< /Size ${maxObject + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(output, 'latin1')
}

interface ViewerWindow {
  PDFViewerApplication?: {
    eventBus?: { on?: (name: string, listener: (event: { message?: string }) => void) => void }
    pdfViewer?: { currentScale: number; pagesCount: number }
  }
}

interface ViewerState {
  bodyBg: string
  borderBottom: string
  displayWidth: number
  pages: number
  scale: number
  src: string
  toolbarDisplay: string
}

async function readViewerState(page: Page): Promise<ViewerState> {
  return page.evaluate(() => {
    const frame = document.querySelector(
      '[aria-label="附件预览"] iframe',
    ) as HTMLIFrameElement | null
    const doc = frame?.contentDocument ?? null
    const app = (frame?.contentWindow as ViewerWindow | null)?.PDFViewerApplication
    const pageElement = doc?.querySelector('.page') as HTMLElement | null
    const toolbar = doc?.querySelector('#toolbarContainer') as HTMLElement | null
    const pageStyle = pageElement ? doc?.defaultView?.getComputedStyle(pageElement) : null
    return {
      bodyBg: doc
        ? doc
            .defaultView!.getComputedStyle(doc.documentElement)
            .getPropertyValue('--body-bg-color')
            .trim()
        : '',
      borderBottom: pageStyle?.borderBottom ?? '',
      displayWidth: pageElement?.getBoundingClientRect().width ?? 0,
      pages: doc ? doc.querySelectorAll('.page').length : 0,
      scale: app?.pdfViewer?.currentScale ?? 0,
      src: frame?.getAttribute('src') ?? '',
      toolbarDisplay: toolbar && doc ? doc.defaultView!.getComputedStyle(toolbar).display : '',
    }
  })
}

/** 用 CDP 合成真实双指外扩；与 APP 内 in-app Browser 使用的是同一套官方 PinchToZoom。 */
async function pinchToZoomIn(page: Page): Promise<void> {
  const client = await page.context().newCDPSession(page)
  await client.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 })
  const box = await page.locator('[aria-label="附件预览"] iframe').boundingBox()
  const centerX = (box?.x ?? 0) + (box?.width ?? 390) / 2
  const centerY = (box?.y ?? 0) + (box?.height ?? 500) / 2
  const point = (x: number, y: number) => ({
    x,
    y,
    radiusX: 5,
    radiusY: 5,
    force: 1,
    id: x < centerX ? 1 : 2,
  })
  for (let step = 0; step <= 12; step++) {
    const spread = 40 + (step * 130) / 12
    await client.send('Input.dispatchTouchEvent', {
      type: step === 0 ? 'touchStart' : 'touchMove',
      touchPoints: [point(centerX - spread, centerY), point(centerX + spread, centerY)],
    })
    await page.waitForTimeout(30)
  }
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

test('PDF 内嵌预览走官方 viewer：跨域取数、不回退 demo、无 documenterror、双指捏合', async ({
  page,
  request,
}) => {
  test.slow()
  const upload = await request.post(`${serverUrl}/api/attachment/upload`, {
    headers: { Authorization: `Bearer ${currentHumanToken()}` },
    multipart: {
      file: { name: 'e2e-preview.pdf', mimeType: 'application/pdf', buffer: buildTestPdf(2) },
    },
  })
  expect(upload.status(), await upload.text()).toBe(200)
  const { attachmentRef } = (await upload.json()) as { attachmentRef: string }

  const team = await createTeam(request, 'PDF Team')
  const repo = await rpc<{ id: number }>(request, 'repo/create', {
    teamId: team.id,
    name: `${runPrefix}-pdf-viewer`,
    repoType: 'git',
    gitUrl: `https://example.test/${runPrefix}-pdf-viewer.git`,
  })
  const task = await rpc<{ id: number }>(request, 'task/create', {
    repoId: repo.id,
    title: `${runPrefix} PDF 内嵌预览`,
    timezone: 'UTC',
  })
  await rpc(request, 'comment/create', {
    taskId: task.id,
    content: `PDF 内嵌预览：\n\n[e2e-preview.pdf](${attachmentRef})`,
    attachmentRefs: [attachmentRef],
  })

  // viewer.html?file= 为空串时，官方 viewer 不得回退到内置 demo（compressed.tracemonkey-pldi-09.pdf）。
  const demoRequests: string[] = []
  page.on('request', (request_) => {
    if (/compressed\.tracemonkey/.test(request_.url())) demoRequests.push(request_.url())
  })

  await page.goto(`/home/tasks/${task.id}`)
  const link = page.getByRole('link', { name: /e2e-preview\.pdf/ }).first()
  await expect(link).toBeVisible()
  await link.click()

  const iframe = page.locator('[aria-label="附件预览"] iframe')
  await expect(iframe).toBeVisible()

  // 尽早挂 documenterror 监听，覆盖真实 open（open 在 iframe onLoad 内异步发起）；demo 路径由请求断言排除。
  await page.evaluate(() => {
    const frame = document.querySelector(
      '[aria-label="附件预览"] iframe',
    ) as HTMLIFrameElement | null
    const app = (frame?.contentWindow as ViewerWindow | null)?.PDFViewerApplication
    const target = window as unknown as { __pdfDocErrors: string[] }
    target.__pdfDocErrors = []
    app?.eventBus?.on?.('documenterror', (event) => {
      target.__pdfDocErrors.push(String(event?.message ?? 'error'))
    })
  })

  await page.waitForFunction(() => {
    const frame = document.querySelector(
      '[aria-label="附件预览"] iframe',
    ) as HTMLIFrameElement | null
    const app = (frame?.contentWindow as ViewerWindow | null)?.PDFViewerApplication
    return (app?.pdfViewer?.pagesCount ?? 0) > 0
  })

  const before = await readViewerState(page)
  expect(before.src).toContain('pdfjs-viewer/web/viewer.html?file=')
  // PDF 地址不进 URL query，否则会被官方 validateFileURL 以跨域拒绝。
  expect(before.src).not.toContain('/api/attachment/')
  expect(before.pages).toBe(2)
  expect(before.toolbarDisplay).toBe('none')
  expect(before.bodyBg).toBe('#ffffff')
  expect(before.borderBottom).toContain('1px solid')
  expect(before.displayWidth).toBeGreaterThan(0)

  // 缩放按钮先于捏合：初始 page-width 缩放低于 maxScale，两个方向都可用。
  await page.getByLabel('放大').click()
  await expect
    .poll(async () => (await readViewerState(page)).scale, {
      message: '放大按钮应驱动官方 zoomIn',
      timeout: 5_000,
    })
    .toBeGreaterThan(before.scale)
  const afterZoomIn = await readViewerState(page)
  await page.getByLabel('缩小').click()
  await expect
    .poll(async () => (await readViewerState(page)).scale, {
      message: '缩小按钮应驱动官方 zoomOut',
      timeout: 5_000,
    })
    .toBeLessThan(afterZoomIn.scale)

  await pinchToZoomIn(page)
  await expect
    .poll(async () => (await readViewerState(page)).scale, {
      message: '双指外扩后 viewer 缩放应增大',
      timeout: 5_000,
    })
    .toBeGreaterThan(before.scale)

  const afterPinch = await readViewerState(page)
  expect(afterPinch.displayWidth).toBeGreaterThan(before.displayWidth)

  await expect(
    page
      .locator('[aria-label="附件预览"]')
      .getByText(/\/\s*2/)
      .first(),
  ).toBeVisible()

  const docErrors = await page.evaluate(
    () => (window as unknown as { __pdfDocErrors: string[] }).__pdfDocErrors,
  )
  expect(docErrors).toEqual([])
  expect(demoRequests).toEqual([])
})
