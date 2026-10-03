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
 *
 * 说明：脚本会在临时 config.toml 关闭 codex 0.154 内置的 web_search 工具
 * （顶层 web_search="disabled"；tools.web_search / --disable 均无效），否则不支持该工具的
 * Responses 上游会返回 400。若仍因其它上游能力返回 4xx，脚本如实失败，与网关透传无关。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalModelGateway } from '../src/local-model-gateway/gateway'
import { captureProxySnapshot } from '../src/local-model-gateway/service'
import { createDroppedCounter, PerformanceStore } from '../src/model-performance/store'

const baseUrl = process.env.ACCEPTANCE_OPENAI_RESPONSE_BASE_URL
const apiKey = process.env.ACCEPTANCE_OPENAI_RESPONSE_API_KEY
// 与 verify-local-model-gateway 一致：去掉模型名上的 [..] 变体后缀（provider 不认）。
const model = process.env.ACCEPTANCE_OPENAI_RESPONSE_MODEL?.replace(/\[[^\]]*\]$/u, '')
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
    // 与生产一致：网关 → 上游使用 login env 的代理快照。
    proxy: captureProxySnapshot(process.env),
  })
  if (!registered) throw new Error('gateway registration failed')
  // 不打印模型等 credential 派生值，只打印本地回环网关地址。
  console.log(`codex gateway verify: gatewayBase=${registered.rewrittenBaseUrl}`)

  writeFileSync(
    join(codexHome, 'config.toml'),
    `model = ${JSON.stringify(model)}
model_provider = "acceptance"
sandbox_mode = "read-only"
# codex 0.154 默认发送内置 web_search 工具；部分 Responses 上游不支持该工具会 400。
# 顶层 web_search="disabled" 是唯一能去掉该工具的有效写法（tools.web_search/--disable 均无效）。
web_search = "disabled"

[model_providers.acceptance]
name = "acceptance"
base_url = ${JSON.stringify(registered.rewrittenBaseUrl)}
wire_api = "responses"
env_key = "ACCEPTANCE_OPENAI_RESPONSE_API_KEY"
`,
  )

  // 必须异步 spawn：gateway 就在本进程内，spawnSync 会阻塞事件循环导致 codex 永远等不到响应。
  const proc = Bun.spawn(
    [
      'codex',
      'exec',
      '--skip-git-repo-check',
      '-c',
      'approval_policy=never',
      'reply with the single word hi',
    ],
    {
      cwd: workDir,
      env: { ...process.env, CODEX_HOME: codexHome, ACCEPTANCE_OPENAI_RESPONSE_API_KEY: apiKey },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const killTimer = setTimeout(() => proc.kill(), 180_000)
  const [stdoutText, stderrText] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited
  clearTimeout(killTimer)
  const codexOutput = `${stdoutText}${stderrText}`
  store.flush()
  const record = store.list({ since: 0, until: Date.now() + 60_000, limit: 20, modelOnly: true })
    .items[0]

  console.log(`codex exit=${proc.exitCode ?? ''} signal=${proc.signalCode ?? ''}`)
  if (record) {
    console.log(
      `record: http=${record.httpStatus} outcome=${record.outcome} errorClass=${record.errorClass ?? ''} ` +
        `responseModelSet=${record.responseModel !== null} firstEventMs=${record.firstModelEventMs ?? ''} ` +
        `outputTokens=${record.outputTokens ?? ''} responseCompression=${record.responseCompression} ` +
        `observeFailures=${observeFailures.count()}`,
    )
  } else {
    console.log('record: none')
  }
  if (codexOutput.trim()) {
    console.log(`codex output tail:\n${codexOutput.split('\n').slice(-8).join('\n')}`)
  }

  if (proc.exitCode !== 0 || proc.signalCode !== null) {
    failed = true
    console.error('FAIL: codex turn did not complete')
  }
  if (/ERROR|unsupported model/iu.test(codexOutput)) {
    failed = true
    console.error('FAIL: codex reported an error')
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
