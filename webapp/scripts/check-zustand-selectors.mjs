#!/usr/bin/env node
/**
 * Zustand Selector 危险模式检测器
 *
 * 通过正则分析检测所有 Zustand selector 中的危险模式。
 * 危险模式：selector 中创建了不稳定的引用（对象/数组），导致 Object.is 比较失败。
 *
 * 使用方式：
 *   node scripts/check-zustand-selectors.mjs
 *   # 或
 *   npm run check:zustand
 *
 * 检测的危险模式：
 * 1. selector 中使用 `?? []` 或 `?? {}`（undefined 时创建新引用）
 * 2. selector 中使用 `.filter()`、`.map()`、`.slice()`、`.sort()`（返回新数组）
 * 3. selector 中返回对象字面量（返回新对象）
 *
 * 误报处理：
 * - 如果代码确实安全（如在 useMemo 中使用），可以通过注释禁用检测：
 *   // zustand-stability: ignore
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative } from 'node:path'

const ROOT_DIR = process.cwd()
const SRC_DIR = join(ROOT_DIR, 'src')

// 检测的文件扩展名
const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx']

// 忽略注释的正则
const IGNORE_COMMENT = /\/\/\s*zustand-stability:\s*ignore/

// Zustand store 调用的正则
const ZUSTAND_STORE_CALL = /use(\w+)Store\s*\(/

/**
 * 递归获取目录下所有文件
 */
function getAllFiles(dir, extensions) {
  const files = []
  const entries = readdirSync(dir)

  for (const entry of entries) {
    const fullPath = join(dir, entry)
    const stat = statSync(fullPath)

    if (stat.isDirectory()) {
      if (!entry.startsWith('.') && entry !== 'node_modules' && entry !== 'dist') {
        files.push(...getAllFiles(fullPath, extensions))
      }
    } else if (extensions.includes(extname(entry))) {
      files.push(fullPath)
    }
  }

  return files
}

/**
 * 检测单行中的危险模式
 * 返回 { hasStore, issues }
 */
function checkLine(line) {
  // 跳过忽略注释
  if (IGNORE_COMMENT.test(line)) return { hasStore: false, issues: [] }

  // 检查是否是 Zustand store 调用
  const storeMatch = ZUSTAND_STORE_CALL.exec(line)
  if (!storeMatch) return { hasStore: false, issues: [] }

  const storeName = storeMatch[1]
  const issues = []

  // 检测 ?? [] 模式
  if (/\?\?\s*\[/.test(line)) {
    issues.push({
      type: 'nullish-coalescing-array',
      storeName,
      description: 'Selector uses ?? [] which creates a new array when value is undefined',
      fix: 'Select raw state + useMemo for derived values',
    })
  }

  // 检测 ?? {} 模式
  if (/\?\?\s*\{/.test(line)) {
    issues.push({
      type: 'nullish-coalescing-object',
      storeName,
      description: 'Selector uses ?? {} which creates a new object when value is undefined',
      fix: 'Select raw state + useMemo for derived values',
    })
  }

  // 检测 .filter() 模式
  if (/\.filter\(/.test(line)) {
    issues.push({
      type: 'filter-in-selector',
      storeName,
      description: 'Selector uses .filter() which returns a new array each call',
      fix: 'Select raw array + useMemo for filtering',
    })
  }

  // 检测 .map() 模式
  if (/\.map\(/.test(line)) {
    issues.push({
      type: 'map-in-selector',
      storeName,
      description: 'Selector uses .map() which returns a new array each call',
      fix: 'Select raw array + useMemo for mapping',
    })
  }

  // 检测 .slice() 模式
  if (/\.slice\(/.test(line)) {
    issues.push({
      type: 'slice-in-selector',
      storeName,
      description: 'Selector uses .slice() which returns a new array each call',
      fix: 'Select raw array + useMemo for slicing',
    })
  }

  // 检测 .sort() 模式
  if (/\.sort\(/.test(line)) {
    issues.push({
      type: 'sort-in-selector',
      storeName,
      description: 'Selector uses .sort() which returns a new array each call',
      fix: 'Select raw array + useMemo for sorting',
    })
  }

  // 检测对象字面量模式
  if (/=>\s*\{[^}]*\}/.test(line)) {
    issues.push({
      type: 'object-literal-in-selector',
      storeName,
      description: 'Selector returns object literal which creates a new object each call',
      fix: 'Select individual fields or use shallow comparator',
    })
  }

  return { hasStore: true, issues }
}

/**
 * 检测文件中的危险模式
 */
function checkFile(filePath) {
  const content = readFileSync(filePath, 'utf-8')
  const lines = content.split('\n')
  const relativePath = relative(ROOT_DIR, filePath)
  const issues = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const result = checkLine(line, i + 1)

    if (result.hasStore && result.issues.length > 0) {
      for (const issue of result.issues) {
        issues.push({
          file: relativePath,
          line: i + 1,
          ...issue,
          code: line.trim(),
        })
      }
    }
  }

  return issues
}

/**
 * 主函数
 */
function main() {
  console.log('🔍 Checking Zustand selectors for unstable references...\n')

  const files = getAllFiles(SRC_DIR, EXTENSIONS)
  let totalIssues = 0
  const allIssues = []

  for (const file of files) {
    const issues = checkFile(file)
    if (issues.length > 0) {
      allIssues.push(...issues)
      totalIssues += issues.length
    }
  }

  if (totalIssues === 0) {
    console.log('✅ No unstable selector patterns found.\n')
    process.exit(0)
  }

  // 按文件分组显示
  const grouped = {}
  for (const issue of allIssues) {
    if (!grouped[issue.file]) grouped[issue.file] = []
    grouped[issue.file].push(issue)
  }

  for (const [file, issues] of Object.entries(grouped)) {
    console.log(`📄 ${file}`)
    for (const issue of issues) {
      console.log(`  Line ${issue.line}: [${issue.type}]`)
      console.log(`    Store: use${issue.storeName}Store`)
      console.log(`    ${issue.description}`)
      console.log(`    Code: ${issue.code}`)
      console.log(`    Fix: ${issue.fix}`)
      console.log()
    }
  }

  console.log(
    `\n❌ Found ${totalIssues} potential issue(s) in ${Object.keys(grouped).length} file(s).\n`,
  )
  console.log('Note: These patterns MAY cause React error #185 (Maximum update depth exceeded).')
  console.log('Not all patterns are always dangerous — context matters.')
  console.log('Use // zustand-stability: ignore to suppress false positives.\n')

  process.exit(1)
}

main()
