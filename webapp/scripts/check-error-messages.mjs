#!/usr/bin/env node
/**
 * AUTH-05 门禁：UI 错误展示必须经 errorText（保证错误码跟随），禁止裸 .message 直出。
 *
 * 规则与豁免见提案 §4 / 附录 C。命中输出 file:line，退出码 1；无命中退出码 0。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import process from 'node:process'

const ROOT = new URL('..', import.meta.url).pathname
const SRC = join(ROOT, 'src')

const IDENT = '(?:e|err|error|cause|caught|ex|exception|reason|failure|problem)'
// 盲区：事件字段（event.message）不在 IDENT 里，所以「事件对象裸直出 UI」抓不到。
// 不把 event 加进来：它在 RawEvent（如 stream-handler 的 event.message，非 UI 错误）与 UI 错误
// 两条链路上同名不同义，加了会误报；发现同类命中时按「是否流向 UI 展示」人工判定。
// R1 裸错误消息读取：<ident>.message / <ident>?.message
const R1 = new RegExp(`\\b${IDENT}\\b\\s*(?:\\?\\.|\\.)message\\b`)
// R2 转字符串 / 栈：String(<ident>) 或 <ident>.stack
const R2 = new RegExp(`\\b(?:String\\(\\s*${IDENT}\\s*\\)|${IDENT}\\.stack)`)
// R3 code:message 拼接：模板串插值 或 字符串拼接
const R3_TEMPLATE = /\$\{[^}]*\.code[^}]*\}\s*:\s*\$\{[^}]*\.message[^}]*\}/
const R3_CONCAT = /\.code\s*\+\s*['"]\s*:\s*['"]\s*\+\s*[^;]*\.message/

const EXEMPT_FILES = [
  'src/lib/sdk/',
  'src/utils/app-diagnostics.ts',
  'src/services/diagnostic-log.ts',
  'src/lib/mermaid.ts',
  'src/plugins/file-download.ts',
]
const EXEMPT_LINES = new Set([
  'src/services/session-lifecycle.ts:16',
  'src/components/error-boundary.tsx:36',
  'src/components/markdown/mermaid-block.tsx:38',
  // provider 自检返回的是结构化上游错误（code/message/httpStatus/rawResponse），
  // 不是抛出的 SdkError；这里要如实展示上游错误，故豁免（随文件行号维护）。
  'src/pages/providers/provider-self-test-sheet.tsx:41',
  'src/pages/providers/provider-self-test-sheet.tsx:67',
])

const files = []
;(function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path)
    else if (/\.(ts|tsx)$/.test(path)) files.push(path)
  }
})(SRC)

const violations = []
for (const file of files) {
  const rel = relative(ROOT, file)
  if (EXEMPT_FILES.some((prefix) => rel.startsWith(prefix))) continue
  const lines = readFileSync(file, 'utf8').split('\n')
  lines.forEach((line, index) => {
    const key = `${rel}:${index + 1}`
    if (EXEMPT_LINES.has(key)) return
    const hit = R1.test(line) || R2.test(line) || R3_TEMPLATE.test(line) || R3_CONCAT.test(line)
    if (hit) violations.push({ key, line: line.trim() })
  })
}

if (violations.length > 0) {
  console.error(`check-error-messages: ${violations.length} violation(s)`)
  for (const violation of violations) {
    console.error(`  ${violation.key}  ${violation.line.slice(0, 120)}`)
  }
  console.error('UI 错误展示请改用 errorText(error[, text])；诊断/机制白名单见脚本 EXEMPT_*。')
  process.exit(1)
}
console.log(`check-error-messages: 0 violations (${files.length} files scanned)`)
