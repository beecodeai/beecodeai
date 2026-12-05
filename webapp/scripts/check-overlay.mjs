#!/usr/bin/env node
/**
 * 弹层入口门禁：新弹层必须走共享组件，不允许再绕过。
 *
 * 背景：任务 45217 的盘点只按 <Modal> 做，漏了直接 <Drawer>、旧 Dialog 和
 * 浏览器原生 confirm；任务 45269 又把它们收回共享 Modal。这个脚本把「不再绕过」
 * 变成可执行的检查，避免下一个页面再写一套。
 *
 * 规则：
 * 1. 禁止 window.confirm / window.alert / window.prompt；
 * 2. 禁止 import 已删除的 @/components/ui/dialog；
 * 3. 除手机专用外壳外，禁止直接渲染 <Drawer>；
 * 4. 除共享外壳外，禁止直接使用 @radix-ui/react-dialog（整页层走 FullscreenSheet）。
 *
 * 手机专用例外（桌面分别用 Popover / Modal，手机才用底部抽屉）：
 * - src/components/ui/modal.tsx（共享外壳内部）
 * - src/components/picker-modal.tsx（共享选择器外壳，手机端复用 Drawer）
 * - src/pages/tasks/list.tsx（任务列表切团队）
 * - src/components/attachment-preview/action-sheet.tsx（附件操作面板）
 * - src/components/ui/drawer.tsx（Drawer 定义本身）
 *
 * 使用方式：
 *   node scripts/check-overlay.mjs
 *   npm run check:overlay
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative } from 'node:path'

const ROOT_DIR = process.cwd()
const SRC_DIR = join(ROOT_DIR, 'src')
const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx']

const DIALOG_ALLOWLIST = new Set([
  'src/components/ui/modal.tsx',
  'src/components/ui/fullscreen-sheet.tsx',
])

const DRAWER_ALLOWLIST = new Set([
  'src/components/ui/modal.tsx',
  'src/components/ui/drawer.tsx',
  'src/components/picker-modal.tsx',
  'src/pages/tasks/list.tsx',
  'src/components/attachment-preview/action-sheet.tsx',
])

function getAllFiles(dir) {
  const files = []
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry)
    const stat = statSync(fullPath)
    if (stat.isDirectory()) {
      if (!entry.startsWith('.') && entry !== 'node_modules' && entry !== 'dist') {
        files.push(...getAllFiles(fullPath))
      }
    } else if (EXTENSIONS.includes(extname(entry))) {
      files.push(fullPath)
    }
  }
  return files
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length
}

const issues = []

for (const file of getAllFiles(SRC_DIR)) {
  const relativePath = relative(ROOT_DIR, file).split('\\').join('/')
  const source = readFileSync(file, 'utf8')

  for (const match of source.matchAll(/window\.(confirm|alert|prompt)\s*\(/g)) {
    issues.push({
      file: relativePath,
      line: lineOf(source, match.index),
      reason: '浏览器原生弹窗；改用共享 Modal 的 confirm 变体',
    })
  }

  for (const match of source.matchAll(/from\s+['"]@\/components\/ui\/dialog['"]/g)) {
    issues.push({
      file: relativePath,
      line: lineOf(source, match.index),
      reason: '旧 Dialog 已删除；改用 @/components/ui/modal',
    })
  }

  if (!DRAWER_ALLOWLIST.has(relativePath)) {
    for (const match of source.matchAll(/<Drawer(?=[\s/>])/g)) {
      issues.push({
        file: relativePath,
        line: lineOf(source, match.index),
        reason: '直接渲染 Drawer；改用 Modal（手机专用外壳才允许，见脚本 allowlist）',
      })
    }
  }

  if (!DIALOG_ALLOWLIST.has(relativePath)) {
    for (const match of source.matchAll(/from\s+['"]@radix-ui\/react-dialog['"]/g)) {
      issues.push({
        file: relativePath,
        line: lineOf(source, match.index),
        reason:
          '直接使用 Radix Dialog；整页层改用 FullscreenSheet（共享外壳才允许，见脚本 allowlist）',
      })
    }
  }
}

if (issues.length === 0) {
  console.log('✅ No bypassed overlay entries found.\n')
  process.exit(0)
}

for (const issue of issues) {
  console.log(`❌ ${issue.file}:${issue.line}  ${issue.reason}`)
}
console.log(`\n❌ Found ${issues.length} bypassed overlay entr(y/ies).\n`)
process.exit(1)
