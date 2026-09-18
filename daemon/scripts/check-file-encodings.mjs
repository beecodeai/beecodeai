import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

/**
 * 受版本控制的 PowerShell 脚本必须带 UTF-8 BOM。
 *
 * Windows PowerShell 5.1 在无 BOM 时按 ANSI 代码页解码，中文注释和字符串会乱码，
 * 甚至因引号/大括号被错误解码而直接失败。全仓只有 .ps1 使用 UTF-8 BOM，其余文件不带，
 * 因此该检查只覆盖 .ps1；用单一实现同时服务测试门禁与 pre-commit。
 */

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf])
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

export function hasUtf8Bom(path) {
  return readFileSync(path).subarray(0, UTF8_BOM.length).equals(UTF8_BOM)
}

export function findMissingBom(paths) {
  return paths.filter((path) => !hasUtf8Bom(path))
}

export function listTrackedPowerShellFiles(root = repoRoot) {
  const output = execFileSync('git', ['ls-files', '-z', '*.ps1'], { cwd: root, encoding: 'utf8' })
  return output
    .split('\0')
    .filter(Boolean)
    .map((path) => resolve(root, path))
}

export function addUtf8Bom(path) {
  const content = readFileSync(path)
  if (!content.subarray(0, UTF8_BOM.length).equals(UTF8_BOM)) {
    writeFileSync(path, Buffer.concat([UTF8_BOM, content]))
  }
}

function check(files = listTrackedPowerShellFiles()) {
  const missing = findMissingBom(files)
  if (missing.length === 0) {
    console.log(`PowerShell BOM check passed (${files.length} files)`)
    return 0
  }
  console.error(
    '以下 PowerShell 脚本缺少 UTF-8 BOM（Windows PowerShell 5.1 会把中文按 ANSI 解码）：',
  )
  for (const path of missing) console.error(`  ${relative(repoRoot, path)}`)
  console.error('修复：bun daemon/scripts/check-file-encodings.mjs --fix')
  return 1
}

function selftest() {
  const tempDir = mkdtempSync(join(tmpdir(), 'beecodeai-file-encodings-'))
  try {
    const withBom = join(tempDir, 'with-bom.ps1')
    const withoutBom = join(tempDir, 'without-bom.ps1')
    writeFileSync(withBom, Buffer.concat([UTF8_BOM, Buffer.from('Write-Host "中文"\n')]))
    writeFileSync(withoutBom, Buffer.from('Write-Host "中文"\n'))
    if (findMissingBom([withBom, withoutBom]).length !== 1) {
      throw new Error('selftest 未识别去掉 BOM 的负例')
    }
    if (findMissingBom([withBom]).length !== 0) throw new Error('selftest 误报带 BOM 的正例')
    addUtf8Bom(withoutBom)
    if (findMissingBom([withoutBom]).length !== 0) throw new Error('selftest 的 --fix 未补回 BOM')
    console.log('PowerShell BOM selftest passed')
    return 0
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--selftest')) return selftest()
  if (argv.includes('--fix')) {
    for (const path of findMissingBom(listTrackedPowerShellFiles())) addUtf8Bom(path)
  }
  return check()
}

if (basename(process.argv[1] ?? '') === basename(new URL(import.meta.url).pathname)) {
  process.exitCode = main()
}
