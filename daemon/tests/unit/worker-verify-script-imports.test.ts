import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { MANAGED_RUNTIME_TYPES } from '../../src/runtime/managed-runtime-manifest'

const daemonRoot = fileURLToPath(new URL('../..', import.meta.url))
const verifyScripts = [
  'scripts/verify-pi-worker-resume.ts',
  'scripts/verify-runtime-worker.ts',
  'scripts/verify-runtime-worker-sigkill.ts',
]

const runtimeParameterizedScripts = [
  'scripts/verify-runtime-worker.ts',
  'scripts/verify-runtime-worker-sigkill.ts',
]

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

    expect(pkg.dependencies['@tencent-ai/agent-sdk']).toBe('0.3.250')
    expect(pkg.scripts.postinstall).toContain('bun scripts/patch-codebuddy-sdk.mjs')
    expect(patch).toContain("const EXPECTED_VERSION = '0.3.250'")
    expect(patch).toContain('expected one anchor')
    expect(auth).toContain('requestTimeoutMs: timeout')
    expect(auth).toContain("AuthenticationError('cancelled'")
    expect(authTypes).toContain('signal?: AbortSignal;')
    expect(authTypes).toContain('timeout?: number;')
    expect(auth).toContain('rejectLogoutAbort')
    expect(auth).toContain("signal?.removeEventListener('abort', onLogoutAbort)")
    expect(authTypes).toContain('Cancels logout and closes the CLI transport.')
  })

  it('keeps legacy generic runtime verifier commands aligned for runtimes not migrated to L2', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }
    const coveredRuntimes = Object.entries(pkg.scripts)
      .filter(
        ([name, command]) =>
          name.endsWith('-worker-runtime') && command.includes('verify-runtime-worker.ts'),
      )
      .map(
        ([name, command]) =>
          command.match(/RUNTIME_WORKER_VERIFY_RUNTIME=([^ ]+)/)?.[1] ??
          (name === 'verify:pi-worker-runtime' ? 'pi' : undefined),
      )
      .filter((runtimeType): runtimeType is string => runtimeType !== undefined)

    expect(new Set(coveredRuntimes)).toEqual(
      new Set(MANAGED_RUNTIME_TYPES.filter((runtimeType) => runtimeType !== 'codex')),
    )
  })

  it('use the managed runtime factory rather than a runtime-specific compatibility export', () => {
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

  it("uses each runtime's actual idle process count before asserting tool descendants", () => {
    const source = readFileSync(`${daemonRoot}/scripts/verify-runtime-worker.ts`, 'utf8')

    expect(source).toMatch(/runtimeType === 'mimocode'\s*\?\s*3/)
    expect(source).toContain("runtimeType === 'mimocode' ? 4 : 3")
    expect(source).toMatch(/waitForToolProcess\([\s\S]*?'sleep 10'/)
    expect(source).toContain('command.includes(commandNeedle)')
    expect(source).toContain('await waitFor(() => !existsSync(cgroupPath)')
  })

  it('aborts a started Worker when verifier assertions release its registry entry', () => {
    const source = readFileSync(`${daemonRoot}/scripts/verify-runtime-worker.ts`, 'utf8')
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }

    expect(pkg.scripts['verify:codebuddy-worker-failure']).toContain(
      'RUNTIME_WORKER_VERIFY_POST_START_FAILURE=1',
    )
    expect(source).toContain('registry.failWorkerSession(sessionId')
    expect(source).toContain('if (workerStarted && worker && !workerClosed)')
    expect(source).toContain('await worker.abort()')
  })

  it('covers MiMo mid-turn input, subsequent turns, raw durability, and projector status', () => {
    const source = readFileSync(`${daemonRoot}/scripts/verify-runtime-worker.ts`, 'utf8')

    expect(source).toContain('MiMo mid-turn input')
    expect(source).toContain('countTurnEndedFacts')
    expect(source).toContain("message.kind === 'raw'")
    expect(source).toContain("registry.get(sessionId)?.status === 'idle'")
  })

  it('routes the OpenCode verifier through the managed Worker chain, not a daemon-local runtime', () => {
    const source = readFileSync(`${daemonRoot}/scripts/verify-opencode.ts`, 'utf8')

    expect(source).toContain("RUNTIME_WORKER_VERIFY_RUNTIME = 'opencode'")
    expect(source).toContain("import('./verify-runtime-worker')")
    expect(source).not.toContain('OpenCodeRuntime')
  })

  it('provides dedicated MiMo runtime and serve-SIGKILL verification commands', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }
    const sigkill = readFileSync(`${daemonRoot}/scripts/verify-runtime-worker-sigkill.ts`, 'utf8')

    expect(pkg.scripts['verify:mimo-worker-runtime']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=mimocode',
    )
    expect(pkg.scripts['verify:mimo-worker-sigkill']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=mimocode',
    )
    expect(sigkill).toContain("targetCommand.includes('mimo')")
    expect(sigkill).toContain("targetCommand.includes('serve')")
  })

  it('provides a real MiMo local-to-worker and worker-to-local resume verifier', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }
    const source = readFileSync(`${daemonRoot}/scripts/verify-mimo-worker-resume.ts`, 'utf8')

    expect(pkg.scripts['verify:mimo-worker-resume']).toContain('verify-mimo-worker-resume.ts')
    expect(source).toContain("createPerSessionServer('mimo'")
    expect(source).toContain('local-to-worker')
    expect(source).toContain('worker-to-local')
    expect(source).toContain('runtimeSessionId')
    expect(source).toContain('real-not-found-classification')
    expect(source).toContain("reason === 'not_found'")
    expect(source).not.toContain('registry.entries()')
    expect(source).toContain('activeWorkerSessionIds')
  })

  it('provides Qwen managed runtime and SIGKILL verification commands', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }
    const runtime = readFileSync(`${daemonRoot}/scripts/verify-runtime-worker.ts`, 'utf8')
    const source = readFileSync(`${daemonRoot}/scripts/verify-runtime-worker-sigkill.ts`, 'utf8')

    expect(pkg.scripts['verify:qwencode-worker-runtime']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=qwencode',
    )
    expect(pkg.scripts['verify:qwencode-worker-sigkill']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=qwencode',
    )
    expect(runtime).toContain('const sessionId = 800_000')
    expect(source).toContain("runtimeType === 'qwencode' || runtimeType === 'claude'")
    expect(source).toContain('? randomUUID()')
    expect(source).toContain('if (hasManagedServe) assert(terminal')
  })

  it('provides CodeBuddy managed runtime and SIGKILL verification commands', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }

    expect(pkg.scripts['verify:codebuddy-worker-runtime']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=codebuddy',
    )
    expect(pkg.scripts['verify:codebuddy-worker-sigkill']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=codebuddy',
    )
  })

  it('provides Claude managed runtime and SIGKILL verification commands', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }

    expect(pkg.scripts['verify:claude-worker-runtime']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=claude',
    )
    expect(pkg.scripts['verify:claude-worker-sigkill']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=claude',
    )
    expect(pkg.scripts['verify:claude-worker-resume']).toBe(
      'bun scripts/verify-claude-worker-resume.ts',
    )
  })

  it('provides DeepSeek Harness verification for all three Model APIs', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }
    const runtime = readFileSync(`${daemonRoot}/scripts/verify-runtime-worker.ts`, 'utf8')

    expect(pkg.scripts['verify:deepseekharness-worker-runtime']).toContain(
      'RUNTIME_WORKER_VERIFY_MODEL_API=openai.chat',
    )
    expect(pkg.scripts['verify:deepseekharness-anthropic']).toContain(
      'RUNTIME_WORKER_VERIFY_MODEL_API=anthropic.messages',
    )
    expect(pkg.scripts['verify:deepseekharness-chat']).toContain(
      'RUNTIME_WORKER_VERIFY_MODEL_API=openai.chat',
    )
    expect(pkg.scripts['verify:deepseekharness-responses']).toContain(
      'RUNTIME_WORKER_VERIFY_MODEL_API=openai.responses',
    )
    expect(runtime).toContain('modelApi,')
    const dedicated = readFileSync(`${daemonRoot}/scripts/verify-deepseekharness.ts`, 'utf8')
    expect(dedicated).toContain('resumeSession')
    expect(dedicated).toContain('{{EXAMPLE}}')
  })

  it('keeps Claude multi-turn steering and context usage in the real runtime verifier', () => {
    const source = readFileSync(`${daemonRoot}/scripts/verify-runtime-worker.ts`, 'utf8')

    expect(source).toContain("runtimeType === 'claude'")
    expect(source).toContain('CLAUDE_MIDTURN_OK')
    expect(source).toContain('Claude context usage must be available')
    expect(source).toContain('claude-mcp-server.mjs')
    expect(source).toContain('general-purpose subagent')
  })

  it('keeps Codex SIGKILL and resume compatibility in dedicated verifiers', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }
    const sigkill = readFileSync(`${daemonRoot}/scripts/verify-runtime-worker-sigkill.ts`, 'utf8')
    const resume = readFileSync(`${daemonRoot}/scripts/verify-codex-worker-resume.ts`, 'utf8')

    expect(pkg.scripts['verify:codex-worker-runtime']).toBeUndefined()
    expect(pkg.scripts['verify:codex-worker-sigkill']).toContain(
      'RUNTIME_WORKER_VERIFY_RUNTIME=codex',
    )
    expect(pkg.scripts['verify:codex-worker-resume']).toBe(
      'bun scripts/verify-codex-worker-resume.ts',
    )
    expect(sigkill).toContain('ACCEPTANCE_OPENAI_RESPONSE_API_KEY')
    expect(resume).toContain('ACCEPTANCE_OPENAI_RESPONSE_API_KEY')
    expect(resume).toContain('readWorkerMessages')
    expect(resume).toContain('project codename')
    expect(resume).not.toContain('Remember this exact token')
    expect(resume).toContain('real-not-found-classification')
    expect(resume).toContain('worker-to-worker-restart')
    expect(resume).toContain('worker-to-local')
    expect(resume).toContain('local-to-worker')
    expect(resume).toContain("reason === 'not_found'")
  })

  it('provides a real concurrent Claude session isolation verifier', () => {
    const pkg = JSON.parse(readFileSync(`${daemonRoot}/package.json`, 'utf8')) as {
      scripts: Record<string, string>
    }
    const source = readFileSync(`${daemonRoot}/scripts/verify-claude-worker-isolation.ts`, 'utf8')
    const fixture = readFileSync(`${daemonRoot}/scripts/fixtures/claude-mcp-server.mjs`, 'utf8')

    expect(pkg.scripts['verify:claude-worker-isolation']).toBe(
      'bun scripts/verify-claude-worker-isolation.ts',
    )
    expect(source).toContain('Promise.all')
    expect(source).toContain('CLAUDE_SESSION_MARKER')
    expect(fixture).toContain("key.startsWith('BEECODEAI_')")
    expect(fixture).not.toContain('process.env.BEECODEAI_AGENT_ID')
    expect(fixture).not.toContain('process.env.BEECODEAI_TASK_ID')
    expect(source).toContain('BEECODEAI_WORKER_SEED_CANARY')
    expect(source).toContain('daemon-path-canary')
    expect(source).toContain("entry.startsWith('ACCEPTANCE_')")
    expect(source).toContain("entry.startsWith('DEEPSEEK_')")
    expect(source).not.toContain(`text.includes('"beecodeaiEnvKeys":[]')`)
    expect(source).toContain('PATH')
    expect(source).toContain('workdir')
    expect(source).toContain('activeWorkerSessionIds')
    expect(fixture).toContain("name: 'session_probe'")
  })
})
