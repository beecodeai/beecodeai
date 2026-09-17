import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

function listTypeScriptSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    return entry.isDirectory()
      ? listTypeScriptSources(path)
      : entry.name.endsWith('.ts')
        ? [path]
        : []
  })
}

// `daemon/src/server.ts` 已在 a8c444f2 删除。只匹配作为独立文件名/路径段的 `server.ts`：
// 前后不允许粘连单词字符、`.` 或 `-`，避免把 `opencode-server.ts` 这类合法模块误判为残留引用。
const DELETED_SERVER_REFERENCE = /(?<![\w.-])server\.ts(?![\w])/

function referencesDeletedServerTs(contents: string): boolean {
  return DELETED_SERVER_REFERENCE.test(contents)
}

describe('daemon composition entrypoint', () => {
  it('uses Daemon as the only production process identity without an AgentServer shim', () => {
    const entrypoint = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
    const composition = readFileSync(new URL('../src/daemon.ts', import.meta.url), 'utf8')
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
    const claude = readFileSync(new URL('../CLAUDE.md', import.meta.url), 'utf8')
    expect(entrypoint).toContain("import { Daemon } from './daemon'")
    expect(entrypoint).toContain('new Daemon({')
    expect(entrypoint).toContain('runtimeStatePath: daemonRuntimeStatePath(getBeecodeaiDir())')
    expect(entrypoint).not.toContain('AgentServer')
    expect(composition).not.toContain('AgentServer')
    for (const document of [readme, claude]) {
      expect(document).not.toContain('AgentServer')
      expect(document).not.toContain('├── server.ts')
    }
  })

  it('keeps deleted server.ts owner references out of production sources', () => {
    const sourceRoot = fileURLToPath(new URL('../src', import.meta.url))
    const staleReferences = listTypeScriptSources(sourceRoot).filter((path) =>
      referencesDeletedServerTs(readFileSync(path, 'utf8')),
    )
    expect(staleReferences).toEqual([])
  })

  it('matches only the deleted top-level server.ts path, not -server.ts module names', () => {
    // 合法负例：文件名以 -server.ts 结尾，不是被删的顶层 src/server.ts
    expect(referencesDeletedServerTs('`opencode-server.ts` 只给 opencode 写该键')).toBe(false)
    expect(referencesDeletedServerTs('worker-server.ts 提供控制面')).toBe(false)
    expect(referencesDeletedServerTs('loopback-callback-server.ts 用于验证')).toBe(false)
    // 正例：对已删除顶层 server.ts 的路径引用必须命中
    expect(referencesDeletedServerTs('server.ts 在初始化时 set')).toBe(true)
    expect(referencesDeletedServerTs('由上层（server.ts）注册')).toBe(true)
    expect(referencesDeletedServerTs('src/server.ts')).toBe(true)
  })
})
