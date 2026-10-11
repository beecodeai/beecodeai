#!/usr/bin/env node
/**
 * 组装内嵌 PDF.js viewer 的运行时资产到 webapp/public/pdfjs-viewer/（.gitignore）。
 *
 * 1. 解压 vendor/pdfjs-viewer/viewer-web.tar.gz（官方 viewer 应用子集）；
 * 2. 从 node_modules/pdfjs-dist 拷入 legacy 核心 build/ 与 cmaps/、standard_fonts/；
 * 3. 校验 viewer 版本 == pdfjs-dist 版本。
 *
 * 幂等：public 侧有 .assembled.json 且 pdfjs-dist 版本与归档未变、关键文件齐全时跳过。
 * 由 npm predev/prebuild 与 vite 的 configureServer/buildStart 调用，覆盖直接跑 vite 的入口。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as tar from 'tar'
import {
  ARCHIVE_PATH,
  CORE_BUILD_FILES,
  PDFJS_ASSET_DIRS,
  PDFJS_DIST_DIR,
  PUBLIC_VIEWER_DIR,
  VIEWER_CSS_MARKER,
  VIEWER_OVERRIDE_CSS,
} from './pdfjs-viewer-config.mjs'

const MARKER_PATH = path.join(PUBLIC_VIEWER_DIR, '.assembled.json')
const BUILD_DIR = path.join(PUBLIC_VIEWER_DIR, 'build')
const WEB_DIR = path.join(PUBLIC_VIEWER_DIR, 'web')

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function pdfjsDistVersion() {
  return readJson(path.join(PDFJS_DIST_DIR, 'package.json')).version
}

function requiredFilesExist() {
  if (!fs.existsSync(path.join(WEB_DIR, 'viewer.html'))) return false
  if (!CORE_BUILD_FILES.every((file) => fs.existsSync(path.join(BUILD_DIR, file)))) return false
  return PDFJS_ASSET_DIRS.every((dir) => fs.existsSync(path.join(WEB_DIR, dir)))
}

function upToDate(pdfjsVersion) {
  if (!fs.existsSync(MARKER_PATH) || !requiredFilesExist()) return false
  try {
    const marker = readJson(MARKER_PATH)
    return (
      marker.pdfjsVersion === pdfjsVersion &&
      marker.archiveMtimeMs === fs.statSync(ARCHIVE_PATH).mtimeMs
    )
  } catch {
    return false
  }
}

/** 把我们的视觉 override 追加到官方 viewer.css 末尾（幂等），保证首帧不闪自带工具栏。 */
function appendViewerOverrideCss() {
  const cssPath = path.join(WEB_DIR, 'viewer.css')
  const css = fs.readFileSync(cssPath, 'utf8')
  if (css.includes(VIEWER_CSS_MARKER)) return
  fs.writeFileSync(cssPath, `${css}\n${VIEWER_OVERRIDE_CSS}\n`)
}

export async function assemblePdfjsViewer() {
  if (!fs.existsSync(ARCHIVE_PATH)) {
    throw new Error(`缺少 vendored 归档：${path.relative(process.cwd(), ARCHIVE_PATH)}`)
  }
  const version = pdfjsDistVersion()
  if (upToDate(version)) return

  fs.mkdirSync(PUBLIC_VIEWER_DIR, { recursive: true })
  await tar.x({ file: ARCHIVE_PATH, cwd: PUBLIC_VIEWER_DIR })

  const vendored = readJson(path.join(PUBLIC_VIEWER_DIR, 'VERSION'))
  if (vendored.pdfjsVersion !== version) {
    throw new Error(
      `vendored viewer 版本(${vendored.pdfjsVersion}) 与 pdfjs-dist(${version}) 不一致，请运行 scripts/vendor-pdfjs-viewer.mjs 重建归档`,
    )
  }

  appendViewerOverrideCss()

  fs.mkdirSync(BUILD_DIR, { recursive: true })
  for (const file of CORE_BUILD_FILES) {
    fs.copyFileSync(path.join(PDFJS_DIST_DIR, 'legacy', 'build', file), path.join(BUILD_DIR, file))
  }
  for (const dir of PDFJS_ASSET_DIRS) {
    fs.cpSync(path.join(PDFJS_DIST_DIR, dir), path.join(WEB_DIR, dir), { recursive: true })
  }

  fs.writeFileSync(
    MARKER_PATH,
    `${JSON.stringify(
      { pdfjsVersion: version, archiveMtimeMs: fs.statSync(ARCHIVE_PATH).mtimeMs },
      null,
      2,
    )}\n`,
  )
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  assemblePdfjsViewer().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
