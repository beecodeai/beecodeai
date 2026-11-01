import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)

const SERVER_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const RUNTIME_WARNING = 'oidc-provider WARNING: Unsupported runtime.'
const IN_MEMORY_WARNING =
  'oidc-provider WARNING: a quick start development-only in-memory adapter is used'

/** 用真实 Bun 子进程跑一段脚本，取 stderr；加载窗口和 console.warn 都是进程级的，必须隔离。 */
function runBun(source: string): Promise<{ stderr: string }> {
  return execFileAsync(process.execPath, ['-e', source], { cwd: SERVER_ROOT })
}

describe('oidc-provider loader', () => {
  it('loads the server module graph without the Bun runtime warning', async () => {
    const { stderr } = await runBun(
      "await import('./src/server.ts'); console.log('SERVER_GRAPH_OK')",
    )
    expect(stderr).not.toContain(RUNTIME_WARNING)
  })

  it('suppresses only the runtime warning and restores console.warn', async () => {
    const { stderr } = await runBun(
      [
        "const { loadOidcProvider } = await import('./src/oidc/oidc-provider-loader.ts')",
        'const Provider = await loadOidcProvider()',
        "if (Provider !== (await loadOidcProvider())) throw new Error('loader did not reuse module')",
        "new Provider('http://localhost:3000')",
        "console.warn('WARN_SENTINEL_AFTER_LOAD')",
      ].join('\n'),
    )
    expect(stderr).not.toContain(RUNTIME_WARNING)
    expect(stderr).toContain(IN_MEMORY_WARNING)
    expect(stderr).toContain('WARN_SENTINEL_AFTER_LOAD')
  })

  it('control: upstream still emits the warning this loader filters', async () => {
    // 上游改写这句文案时这里会失败；届时更新 RUNTIME_WARNING 或删除 loader。
    const { stderr } = await runBun("await import('oidc-provider')")
    expect(stderr).toContain(RUNTIME_WARNING)
  })
})
