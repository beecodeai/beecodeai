/**
 * verify-codex-model-gateway — 真实 Provider + 真实 codex 端到端验收（二进制透传网关）。
 *
 * 用法：
 *   set -a; source <acceptance env file>; set +a
 *   bun run verify:codex-model-gateway
 *
 * 从 ACCEPTANCE_OPENAI_RESPONSE_BASE_URL / _API_KEY / _MODEL 读取真实 responses provider；
 * 起真实 LocalModelGateway，用临时 CODEX_HOME 把 codex 指向网关，跑一次 codex exec，断言：
 *   1. codex turn 正常完成（exit 0）；
 *   2. 观测库落到记录级 outcome=completed 且 responseModel/firstModelEventMs/outputTokens 非空；
 *   3. 打印上游实际 content-encoding（responseCompression）与 observeFailures——若上游在客户端
 *      没发 accept-encoding 时仍压缩，codex 会拿到自己没要求的编码而失败，脚本直接失败，不掩盖。
 * 密钥只在环境变量，不落盘、不进日志；缺凭据则 SKIP。
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalModelGateway } from '../src/local-model-gateway/gateway'
import { createDroppedCounter, PerformanceStore } from '../src/model-performance/store'

const baseUrl = process.env.ACCEPTANCE_OPENAI_RESPONSE_BASE_URL
const apiKey = process.env.ACCEPTANCE_OPENAI_RESPONSE_API_KEY
const model = process.env.ACCEPTANCE_OPENAI_RESPONSE_MODEL
if (!baseUrl || !apiKey || !model) {
  console.log('codex gateway verify: no acceptance credentials, nothing ran')
  process.exit(0)
}

const dir = mkdtempSync(join(tmpdir(), 'verify-codex-gateway-'))
const codexHome = join(dir, 'codex-home')
const workDir = join(dir, 'work')
mkdirSync(codexHome, { recursive: true })
mkdirSync(workDir, { recursive: true })

const store = new PerformanceStore({ dbPath: join(dir, 'performances.db') })
const observeFailures = createDroppedCounter()
const gateway = new LocalModelGateway({ store, observeFailures })

let failed = false
try {
  await gateway.start()
  const registered = gateway.registerSession({
    targetBaseUrl: baseUrl.replace(/\/$/u, ''),
    sessionId: 1,
    taskId: 1,
    agentId: 1,
    runtimeType: 'codex',
    providerId: null,
    modelApi: 'openai.responses',
    proxy: {},
  })
  if (!registered) throw new Error('gateway registration failed')

  writeFileSync(
    join(codexHome, 'config.toml'),
    `model = ${JSON.stringify(model)}
model_provider = "acceptance"
sandbox_mode = "read-only"

[model_providers.acceptance]
name = "acceptance"
base_url = ${JSON.stringify(registered.rewrittenBaseUrl)}
wire_api = "responses"
env_key = "ACCEPTANCE_OPENAI_RESPONSE_API_KEY"
`,
  )

  const result = spawnSync(
    'codex',
    [
      'exec',
      '--skip-git-repo-check',
      '-c',
      'approval_policy=never',
      'reply with the single word hi',
    ],
    {
      cwd: workDir,
      env: { ...process.env, CODEX_HOME: codexHome, ACCEPTANCE_OPENAI_RESPONSE_API_KEY: apiKey },
      encoding: 'utf8',
      timeout: 180_000,
    },
  )
  const codexOutput = `${result.stdout ?? ''}${result.stderr ?? ''}`
  store.flush()
  const record = store.list({ since: 0, until: Date.now() + 60_000, limit: 20, modelOnly: true })
    .items[0]

  console.log(
    `codex exit=${result.status} signal=${result.signal ?? ''} error=${result.error ? String(result.error) : ''}`,
  )
  if (record) {
    console.log(
      `record: http=${record.httpStatus} outcome=${record.outcome} errorClass=${record.errorClass ?? ''} ` +
        `responseModel=${record.responseModel ?? ''} firstEventMs=${record.firstModelEventMs ?? ''} ` +
        `outputTokens=${record.outputTokens ?? ''} responseCompression=${record.responseCompression} ` +
        `observeFailures=${observeFailures.count()}`,
    )
  } else {
    console.log('record: none')
  }
  if (codexOutput.trim()) {
    console.log(`codex output tail:\n${codexOutput.split('\n').slice(-8).join('\n')}`)
  }

  if (result.status !== 0) {
    failed = true
    console.error('FAIL: codex turn did not complete')
  }
  if (!record) {
    failed = true
    console.error('FAIL: no performance record')
  } else {
    if (record.outcome !== 'completed') {
      failed = true
      console.error(`FAIL: outcome=${record.outcome} errorClass=${record.errorClass ?? ''}`)
    }
    if (record.responseModel === null) {
      failed = true
      console.error('FAIL: responseModel is null')
    }
    if (record.firstModelEventMs === null) {
      failed = true
      console.error('FAIL: firstModelEventMs is null')
    }
    if (record.outputTokens === null) {
      failed = true
      console.error('FAIL: outputTokens is null')
    }
  }
} finally {
  await gateway.stop().catch(() => undefined)
  store.close()
  rmSync(dir, { recursive: true, force: true })
}

if (failed) {
  console.error('codex gateway verify: FAILED')
  process.exit(1)
}
console.log('codex gateway verify: PASSED')
