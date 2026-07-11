/**
 * bin/beecodeai 包装脚本集成测试
 *
 * 验证 bash 包装脚本能在任意 CWD 下启动 beecodeai CLI。
 *
 * 防回归背景：
 *  历史上 `bin/beecodeai` 用 `node --import tsx` 加载 TypeScript，其中 `tsx` 是
 *  bare specifier，Node.js 从 CWD 向上查找 node_modules。Agent 子进程 CWD 是
 *  workdir（~/.beecodeai/tasks/{taskId}/workdirs/{agentId}/...），那里没有 node_modules，导致
 *  `ERR_MODULE_NOT_FOUND: Cannot find package 'tsx'`。
 *
 * 修复后改用项目内 `node_modules/.bin/tsx`（绝对路径，CWD 无关），本测试守护
 * 这个不变量：脚本在非项目目录下必须能正常调用。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const PROJECT_DIR = path.resolve(__dirname, '..', '..')
const BIN_SCRIPT = path.join(PROJECT_DIR, 'bin', 'beecodeai')

function runBinScript(args: string[], cwd: string): string {
  return execFileSync('bash', [BIN_SCRIPT, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: 15_000,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

describe('bin/beecodeai 包装脚本', () => {
  it('脚本文件存在', () => {
    expect(existsSync(BIN_SCRIPT)).toBe(true)
  })

  it('在非项目目录下执行 --help 正常返回（核心防回归）', () => {
    // 模拟 agent 子进程 CWD 是空 workdir 的场景
    // 旧实现会因找不到 tsx 抛 ERR_MODULE_NOT_FOUND
    const tempDir = mkdtempSync(path.join(tmpdir(), 'beecodeai-bin-test-'))
    try {
      const output = runBinScript(['--help'], tempDir)
      expect(output).toContain('beecodeai')
      expect(output).toContain('Commands:')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('在项目目录下执行 --help 正常返回（回归保护）', () => {
    const output = runBinScript(['--help'], PROJECT_DIR)
    expect(output).toContain('beecodeai')
    expect(output).toContain('Commands:')
  })

  it('--version 返回版本号', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'beecodeai-bin-test-'))
    try {
      const output = runBinScript(['--version'], tempDir)
      // package.json version 是 0.1.0
      expect(output.trim()).toMatch(/^\d+\.\d+\.\d+/)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
