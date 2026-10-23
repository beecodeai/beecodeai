#!/usr/bin/env node
/**
 * 组装内嵌 PDF.js viewer 的运行时资产到 webapp/public/pdfjs-viewer/（.gitignore）。
 *
 * 1. 解压 vendor/pdfjs-viewer/viewer-web.tar.gz（官方 viewer 应用子集）；
 * 2. 从 node_modules/pdfjs-dist 拷入 legacy 核心 build/ 与 cmaps/、standard_fonts/；
 * 3. 校验 viewer 版本 == pdfjs-dist 版本。
 *
 * 每次全量重建：先删除 public 侧目录再解压/拷贝，不保留 host 上的历史文件；
 * 产物只由归档与 pdfjs-dist 决定，避免本地 Web/APK 构建带入旧版本残留。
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

const BUILD_DIR = path.join(PUBLIC_VIEWER_DIR, 'build')
const WEB_DIR = path.join(PUBLIC_VIEWER_DIR, 'web')

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function pdfjsDistVersion() {
  return readJson(path.join(PDFJS_DIST_DIR, 'package.json')).version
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

  fs.rmSync(PUBLIC_VIEWER_DIR, { recursive: true, force: true })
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
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  assemblePdfjsViewer().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
