/**
 * 内嵌 PDF.js 官方 viewer 的共享配置。
 *
 * 为什么需要 vendor：npm 的 pdfjs-dist 只发布核心引擎（build/）和可复用组件库
 * （web/pdf_viewer.mjs），不发布官方完整 viewer 应用（web/viewer.html + viewer.mjs +
 * PinchToZoom 手势）。官方只在 GitHub release 的 legacy-dist.zip 里提供它，因此我们
 * 从该发行物抽取「viewer 应用」子集，打成 viewer-web.tar.gz 提交；核心/cmaps/字体仍从
 * 已安装的 pdfjs-dist 取（已实测逐字节一致）。
 *
 * legacy 说明：PDF.js 同版本发 dist（modern，需 Chrome 119+）与 legacy-dist（转译+polyfill，
 * 兼容老浏览器）；老机 WebView 114 必须用 legacy。
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PDFJS_VERSION = '4.10.38'
export const UPSTREAM_ZIP = `pdfjs-${PDFJS_VERSION}-legacy-dist.zip`
export const UPSTREAM_URL = `https://github.com/mozilla/pdf.js/releases/download/v${PDFJS_VERSION}/${UPSTREAM_ZIP}`
export const UPSTREAM_SHA256 = 'c85b52b94e081c0443333da0ba4270661b2061da573133984c6272fe3e27bb57'

const here = path.dirname(fileURLToPath(import.meta.url))
export const WEBAPP_DIR = path.resolve(here, '..')
export const VENDOR_DIR = path.join(WEBAPP_DIR, 'vendor', 'pdfjs-viewer')
export const ARCHIVE_PATH = path.join(VENDOR_DIR, 'viewer-web.tar.gz')
export const PUBLIC_VIEWER_DIR = path.join(WEBAPP_DIR, 'public', 'pdfjs-viewer')
export const PDFJS_DIST_DIR = path.join(WEBAPP_DIR, 'node_modules', 'pdfjs-dist')

/** 归档内需要提交的 viewer 应用子集（相对 archive 根）。 */
export const VIEWER_SUBSET = [
  'web/viewer.html',
  'web/viewer.mjs',
  'web/viewer.css',
  'web/images',
  'web/locale/locale.json',
  'web/locale/en-US',
  'web/locale/zh-CN',
  'LICENSE',
]

/** 从 pdfjs-dist 组装到 public 的运行时资产。 */
export const CORE_BUILD_FILES = ['pdf.mjs', 'pdf.worker.mjs', 'pdf.sandbox.mjs']
export const PDFJS_ASSET_DIRS = ['cmaps', 'standard_fonts']

/**
 * 覆盖官方 viewer 的默认视觉：白底、无页边距、隐藏自带工具栏/侧边栏、页间 1px 分割线。
 * 组装时追加到 public 的 viewer.css，保证首帧就不闪自带工具栏。
 * 变量来自官方 viewer.css 的 :root（--body-bg-color / --page-margin / --page-border）。
 */
export const VIEWER_CSS_MARKER = '/* beecodeai-pdf-viewer-override */'
export const VIEWER_OVERRIDE_CSS = `${VIEWER_CSS_MARKER}
:root {
  --body-bg-color: #ffffff !important;
  --page-margin: 0 auto !important;
  --page-border: none !important;
}
#toolbarContainer,
#secondaryToolbar,
#sidebarContainer {
  display: none !important;
}
#viewerContainer {
  inset: 0 !important;
}
.pdfViewer .page {
  border: 0 !important;
  border-bottom: 1px solid rgba(0, 0, 0, 0.12) !important;
  background-clip: border-box !important;
}
.pdfViewer .page:last-of-type {
  border-bottom: 0 !important;
}
`
