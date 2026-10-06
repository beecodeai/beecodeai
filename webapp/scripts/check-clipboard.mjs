#!/usr/bin/env node
/**
 * 剪贴板门禁：复制必须走统一 useClipboard，禁止在 webapp/src 直连浏览器剪贴板。
 *
 * 直连 `navigator.clipboard` / `document.execCommand('copy')` 在 APP WebView 与非安全上下文
 * 下会静默失败（task 43875 的历史问题）。需要复制时使用 `@/hooks/use-clipboard`。
 * 唯一实现 `src/hooks/use-clipboard.ts` 放行；确需直连的场景加 `// clipboard-wrapper: ignore`。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname
const SRC = join(ROOT, 'src')
const ALLOWED = new Set(['src/hooks/use-clipboard.ts'])

const RULES = [
  { name: 'navigator.clipboard', re: /navigator\s*\.\s*clipboard/ },
  { name: "document.execCommand('copy')", re: /document\s*\.\s*execCommand\s*\(\s*['"]copy['"]/ },
]
const IGNORE = /clipboard-wrapper:\s*ignore/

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
  if (ALLOWED.has(rel)) continue
  readFileSync(file, 'utf8')
    .split('\n')
    .forEach((line, index) => {
      if (IGNORE.test(line)) return
      for (const rule of RULES) {
        if (rule.re.test(line)) {
          violations.push({ key: `${rel}:${index + 1}`, rule: rule.name, line: line.trim() })
        }
      }
    })
}

if (violations.length > 0) {
  for (const violation of violations) {
    console.error(`${violation.key}  [${violation.rule}]  ${violation.line}`)
  }
  console.error(
    `\ncheck-clipboard: ${violations.length} violation(s)。复制请使用 @/hooks/use-clipboard；确需直连时加 // clipboard-wrapper: ignore 并说明原因。`,
  )
  process.exit(1)
}
console.log(`check-clipboard: 0 violations (${files.length} files scanned)`)
