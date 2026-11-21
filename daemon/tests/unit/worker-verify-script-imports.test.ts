import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const daemonRoot = fileURLToPath(new URL('../..', import.meta.url))
const verifyScripts = [
  'scripts/verify-pi-worker-resume.ts',
  'scripts/verify-runtime-worker-sigkill.ts',
]

const runtimeParameterizedScripts = ['scripts/verify-runtime-worker-sigkill.ts']

describe('Runtime Worker verification scripts', () => {
  it('pins and applies the fail-closed CodeBuddy authentication lifecycle patch', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      dependencies: Record<string, string>
      scripts: Record<string, string>
    }
    const patch = readFileSync(`${daemonRoot}/scripts/patch-codebuddy-sdk.mjs`, 'utf8')
    const auth = readFileSync(
      `${daemonRoot}/node_modules/@tencent-ai/agent-sdk/lib/auth.js`,
      'utf8',
    )
    const authTypes = readFileSync(
      `${daemonRoot}/node_modules/@tencent-ai/agent-sdk/lib/auth.d.ts`,
      'utf8',
    )
    const typeGuards = readFileSync(
      `${daemonRoot}/node_modules/@tencent-ai/agent-sdk/lib/utils/type-guards.js`,
      'utf8',
    )

    expect(pkg.dependencies['@tencent-ai/agent-sdk']).toBe('0.3.305')
    expect(pkg.scripts.postinstall).toContain('bun scripts/patch-codebuddy-sdk.mjs')
    expect(patch).toContain("const EXPECTED_VERSION = '0.3.305'")
    expect(patch).toContain('expected one anchor')
    // 不把 timeout 透传给 process transport：SDK 会转发成 CLI 不支持的 --request-timeout-ms。
    expect(auth).not.toContain('requestTimeoutMs')
    expect(auth).toContain("AuthenticationError('cancelled'")
    expect(authTypes).toContain('signal?: AbortSignal;')
    expect(authTypes).not.toContain('timeout?: number;')
    expect(auth).toContain('rejectLogoutAbort')
    expect(auth).toContain("signal?.removeEventListener('abort', onLogoutAbort)")
    expect(authTypes).toContain('Cancels logout and closes the CLI transport.')
    // 未知 regular message 不能被 SDK 的 type 白名单提前丢掉；raw 才能落库。
    expect(typeGuards).toContain("return typeof message.type === 'string';")
    expect(typeGuards).not.toContain("type === 'file-history-snapshot'")
  })

  it('uses the managed runtime factory rather than a runtime-specific compatibility export', () => {
    for (const script of verifyScripts) {
      const source = readFileSync(`${daemonRoot}/${script}`, 'utf8')

      expect(source, script).toContain('createRuntimeWorkerSession')
      expect(source, script).not.toContain('createPiWorkerRuntimeSession')
    }

    const piResume = readFileSync(`${daemonRoot}/scripts/verify-pi-worker-resume.ts`, 'utf8')
    expect(piResume).toContain("runtimeType: 'pi'")
  })

  it('allow the real cgroup and SIGKILL verifiers to exercise CodeBuddy and the other managed runtimes', () => {
    for (const script of runtimeParameterizedScripts) {
      const source = readFileSync(`${daemonRoot}/${script}`, 'utf8')

      expect(source, script).toContain('RUNTIME_WORKER_VERIFY_RUNTIME')
      expect(source, script).toContain("from '../src/runtime/managed-runtime-manifest'")
      expect(source, script).toContain('assertManagedRuntimeType(runtimeType)')
    }
  })

  it('look up scopes below the ResourceGuard sessions cgroup', () => {
    for (const script of runtimeParameterizedScripts) {
      const source = readFileSync(`${daemonRoot}/${script}`, 'utf8')

      expect(source, script).toContain("join(cgroupRoot, 'sessions', safeSessionId(sessionId))")
    }
  })

  it('provides dedicated MiMo runtime and serve-SIGKILL verification commands', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }
    const sigkill = readFileSync(`${daemonRoot}/scripts/verify-runtime-worker-sigkill.ts`, 'utf8')

    expect(pkg.scripts['verify:mimo-worker-sigkill']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=mimocode',
    )
    expect(sigkill).toContain("targetCommand.includes('mimo')")
    expect(sigkill).toContain("targetCommand.includes('serve')")
  })

  it('provides Qwen managed runtime and SIGKILL verification commands', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }
    const source = readFileSync(`${daemonRoot}/scripts/verify-runtime-worker-sigkill.ts`, 'utf8')

    expect(pkg.scripts['verify:qwencode-worker-sigkill']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=qwencode',
    )
    expect(source).toContain('function verifierSessionId(): number')
    expect(source).toContain('randomInt(100_000_000, 900_000_000)')
    expect(source).toContain('if (hasManagedServe) assert(terminal')
  })

  it('provides CodeBuddy managed runtime and SIGKILL verification commands', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }

    expect(pkg.scripts['verify:codebuddy-worker-sigkill']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=codebuddy',
    )
  })

  it('provides Claude managed runtime and SIGKILL verification commands', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }

    expect(pkg.scripts['verify:claude-worker-sigkill']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=claude',
    )
  })

  it('provides DeepSeek Harness verification for all three Model APIs', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }

    expect(pkg.scripts['verify:deepseekharness-anthropic']).toContain(
      'RUNTIME_WORKER_VERIFY_MODEL_API=anthropic.messages',
    )
    expect(pkg.scripts['verify:deepseekharness-chat']).toContain(
      'RUNTIME_WORKER_VERIFY_MODEL_API=openai.chat',
    )
    expect(pkg.scripts['verify:deepseekharness-responses']).toContain(
      'RUNTIME_WORKER_VERIFY_MODEL_API=openai.responses',
    )
    const dedicated = readFileSync(`${daemonRoot}/scripts/verify-deepseekharness.ts`, 'utf8')
    expect(dedicated).toContain('session/resume')
    expect(dedicated).toContain('{{EXAMPLE}}')
  })

  it('keeps Codex SIGKILL compatibility in the managed-runtime verifier', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }
    const sigkill = readFileSync(`${daemonRoot}/scripts/verify-runtime-worker-sigkill.ts`, 'utf8')

    expect(pkg.scripts['verify:codex-worker-runtime']).toBeUndefined()
    expect(pkg.scripts['verify:codex-worker-sigkill']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=codex',
    )
    expect(sigkill).toContain('ACCEPTANCE_OPENAI_RESPONSE_API_KEY')
  })
})
