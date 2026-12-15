import assert from 'node:assert/strict'
import test from 'node:test'
import {
  VERIFIERS,
  buildSystemdRunArgs,
  mapCredentials,
  missingCredentials,
  parseArgs,
  runtimeBinary,
  selectVerifiers,
  summarise,
  unitEnvironment,
} from './run-runtime-verifiers.mjs'

test('parseArgs：默认全量、--only 列表、--list、非法参数', () => {
  assert.deepEqual(parseArgs([]), { only: null })
  assert.deepEqual(parseArgs(['--only', 'pi-sigkill,codex-sigkill']), {
    only: ['pi-sigkill', 'codex-sigkill'],
  })
  assert.equal(parseArgs(['--list']).list, true)
  assert.throws(() => parseArgs(['--only']), /needs a comma-separated list/)
  assert.throws(() => parseArgs(['--bogus']), /unexpected argument/)
})

test('selectVerifiers：未知 id 直接报错，不静默跳过', () => {
  assert.equal(selectVerifiers(null).length, VERIFIERS.length)
  assert.ok(VERIFIERS.some((verifier) => verifier.id === 'worker-gate-concurrency'))
  // 与 A 的夜间阶段重复：矩阵不再跑 bootstrap
  assert.ok(!VERIFIERS.some((verifier) => verifier.id === 'pi-bootstrap'))
  assert.deepEqual(
    selectVerifiers(['pi-sigkill']).map((verifier) => verifier.id),
    ['pi-sigkill'],
  )
  assert.throws(() => selectVerifiers(['nope']), /unknown verifier: nope/)
  // 已修好的验证器回到矩阵，不再算已知失败
  assert.deepEqual(
    selectVerifiers(['pi-resume']).map((verifier) => verifier.id),
    ['pi-resume'],
  )
  assert.ok(VERIFIERS.some((verifier) => verifier.id === 'mimocode-sigkill'))
  assert.ok(VERIFIERS.some((verifier) => verifier.id === 'claude-worker-isolation'))
  // 已知失败项不在矩阵里：显式 --only 时必须报错，不能输出 0/0 passed
  assert.throws(() => selectVerifiers(['goose-terminal-sigkill']), /KNOWN_FAILING/)
})

test('mapCredentials：只映射存在的 ACCEPTANCE_* 值', () => {
  const mapped = mapCredentials({
    ACCEPTANCE_ANTHROPIC_API_KEY: 'a',
    ACCEPTANCE_ANTHROPIC_BASE_URL: 'https://example.test',
    ACCEPTANCE_ANTHROPIC_MODEL: 'm',
  })
  assert.deepEqual(mapped, {
    ANTHROPIC_AUTH_TOKEN: 'a',
    ANTHROPIC_BASE_URL: 'https://example.test',
    ANTHROPIC_MODEL: 'm',
  })
})

test('unitEnvironment：cgroup root 指向 unit 自身，带映射凭据与 ACCEPTANCE_*，不带调用方会话变量', () => {
  const env = unitEnvironment(
    { env: { RUNTIME_WORKER_VERIFY_RUNTIME: 'pi' } },
    {
      unitName: 'beecodeai-verify-pi-sigkill',
      baseEnv: {
        HOME: '/home/ubuntu',
        PATH: '/usr/bin',
        ACCEPTANCE_ANTHROPIC_API_KEY: 'k',
        BEECODEAI_SESSION_CONTEXT: 'leak',
        OPENAI_API_KEY: 'caller-value-should-not-win',
      },
    },
  )
  assert.equal(env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT, '/sys/fs/cgroup/system.slice/beecodeai-verify-pi-sigkill.service')
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'k')
  assert.equal(env.ACCEPTANCE_ANTHROPIC_API_KEY, 'k')
  assert.equal(env.BEECODEAI_SESSION_CONTEXT, undefined)
  // 映射值覆盖调用方同名变量，避免把会话里的生产凭据带进验证器。
  assert.equal(env.OPENAI_API_KEY, undefined)
})

test('missingCredentials：按 Runtime / 模型协议判断，不把缺密钥当通过', () => {
  const base = {
    ACCEPTANCE_ANTHROPIC_API_KEY: 'a',
    ACCEPTANCE_OPENAI_API_KEY: 'o',
    ACCEPTANCE_OPENAI_RESPONSE_API_KEY: 'r',
  }
  assert.deepEqual(missingCredentials({ env: {} }, base), [])
  assert.deepEqual(missingCredentials({ env: { RUNTIME_WORKER_VERIFY_RUNTIME: 'codebuddy' } }, {}), [])
  assert.deepEqual(
    missingCredentials({ env: { RUNTIME_WORKER_VERIFY_RUNTIME: 'claude' } }, { ACCEPTANCE_OPENAI_API_KEY: 'o' }),
    ['ACCEPTANCE_ANTHROPIC_API_KEY'],
  )
  assert.deepEqual(
    missingCredentials({ env: { RUNTIME_WORKER_VERIFY_MODEL_API: 'openai.responses' } }, base),
    [],
  )
  assert.deepEqual(
    missingCredentials({ env: { RUNTIME_WORKER_VERIFY_MODEL_API: 'openai.responses' } }, {}),
    ['ACCEPTANCE_OPENAI_RESPONSE_API_KEY'],
  )
  assert.deepEqual(missingCredentials({ env: { RUNTIME_WORKER_VERIFY_RUNTIME: 'pi' } }, {}), [
    'ACCEPTANCE_ANTHROPIC_API_KEY/ACCEPTANCE_OPENAI_API_KEY',
  ])
})

test('runtimeBinary：sigkill 按 Runtime 取命令，goose loopback 走 goose，dsh/bootstrap 不需要', () => {
  assert.equal(runtimeBinary({ env: { RUNTIME_WORKER_VERIFY_RUNTIME: 'mimocode' }, script: '' }), 'mimo')
  assert.equal(runtimeBinary({ env: { RUNTIME_WORKER_VERIFY_RUNTIME: 'qwencode' }, script: '' }), 'qwen')
  assert.equal(runtimeBinary({ env: { RUNTIME_WORKER_VERIFY_RUNTIME: 'kimicode' }, script: '' }), 'kimi')
  assert.equal(runtimeBinary({ env: {}, script: 'scripts/verify-goose-loopback.ts' }), 'goose')
  assert.equal(runtimeBinary({ env: {}, script: 'scripts/verify-worker-gate-concurrency.ts' }), null)
  assert.equal(runtimeBinary({ env: {}, script: 'scripts/verify-deepseekharness.ts' }), null)
})

test('buildSystemdRunArgs：delegate 子域、超时、工作目录与脚本参数', () => {
  const args = buildSystemdRunArgs({
    unitName: 'beecodeai-verify-pi-sigkill',
    timeoutMs: 240_000,
    bunPath: '/usr/local/bin/bun',
    script: 'scripts/verify-runtime-worker-sigkill.ts',
    env: { A: '1' },
  })
  assert.ok(args.includes('--unit=beecodeai-verify-pi-sigkill'))
  assert.ok(args.includes('--property=Delegate=cpu io memory pids'))
  assert.ok(args.includes('--property=DelegateSubgroup=daemon'))
  assert.ok(args.includes('--property=RuntimeMaxSec=240'))
  assert.ok(args.includes('--setenv=A=1'))
  assert.equal(args.at(-2), '/usr/local/bin/bun')
  assert.equal(args.at(-1), 'scripts/verify-runtime-worker-sigkill.ts')
})

test('summarise：失败条目带 id/耗时/退出码，全绿时 ok', () => {
  const ok = summarise([
    { id: 'a', ok: true, exitCode: 0, durationMs: 1000 },
    { id: 'b', ok: true, exitCode: 0, durationMs: 2000 },
  ])
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.lines, ['runtime verifier matrix: 2/2 passed'])
  const failed = summarise([
    { id: 'a', ok: true, exitCode: 0, durationMs: 1000 },
    { id: 'b', ok: false, exitCode: 1, durationMs: 2500 },
  ])
  assert.equal(failed.ok, false)
  assert.deepEqual(failed.lines, ['runtime verifier matrix: 1/2 passed', '  FAIL b (2.5s, exit 1)'])
})
