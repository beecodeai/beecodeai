/**
 * verify-performance-gateway — 真实 Provider 端到端验收（观测网关）。
 *
 * 用法：
 *   set -a; source <acceptance env file>; set +a
 *   bun run verify:performance-gateway
 *
 * 从 ACCEPTANCE_* 环境变量读取 Base URL / Model / Key；密钥不进日志、不落库、不提交。
 * 对 anthropic.messages / openai.chat / openai.responses 各发一次流式请求，经网关
 * 透明转发到真实上游，断言 outcome=completed 且记录到阶段耗时；任一协议缺失凭据则跳过。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalModelGateway } from '../src/local-model-gateway/gateway'
import { PerformanceStore } from '../src/model-performance/store'
import type { EndpointClass, PerformanceModelApi } from '../src/model-performance/types'

interface AcceptanceCase {
  name: string
  endpointClass: EndpointClass
  modelApi: PerformanceModelApi
  apiKey: string | undefined
  baseUrl: string | undefined
  model: string | undefined
}

function cleanModel(model: string): string {
  return model.replace(/\[[^\]]*\]$/u, '')
}

function requestFor(
  modelApi: PerformanceModelApi,
  base: string,
  model: string,
  apiKey: string,
): { endpoint: string; headers: Record<string, string>; body: unknown } {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (modelApi === 'anthropic.messages') {
    headers['x-api-key'] = apiKey
    headers['anthropic-version'] = '2023-06-01'
    return {
      endpoint: base.endsWith('/v1') ? '/messages' : '/v1/messages',
      headers,
      body: {
        model,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'Say hi in 3 words.' }],
        stream: true,
      },
    }
  }
  headers.authorization = `Bearer ${apiKey}`
  if (modelApi === 'openai.chat') {
    return {
      endpoint: base.endsWith('/v1') ? '/chat/completions' : '/v1/chat/completions',
      headers,
      body: {
        model,
        messages: [{ role: 'user', content: 'Say hi in 3 words.' }],
        stream: true,
      },
    }
  }
  return {
    endpoint: base.endsWith('/v1') ? '/responses' : '/v1/responses',
    headers,
    body: { model, input: 'Say hi in 3 words.', stream: true },
  }
}

const dir = mkdtempSync(join(tmpdir(), 'verify-performance-'))
const store = new PerformanceStore({ dbPath: join(dir, 'performances.db') })
const gateway = new LocalModelGateway({ store })
await gateway.start()

const cases: AcceptanceCase[] = [
  {
    name: 'anthropic.messages',
    endpointClass: 'anthropic.messages',
    modelApi: 'anthropic.messages',
    apiKey: process.env.ACCEPTANCE_ANTHROPIC_API_KEY,
    baseUrl: process.env.ACCEPTANCE_ANTHROPIC_BASE_URL,
    model: process.env.ACCEPTANCE_ANTHROPIC_MODEL,
  },
  {
    name: 'openai.chat',
    endpointClass: 'openai.chat',
    modelApi: 'openai.chat',
    apiKey: process.env.ACCEPTANCE_OPENAI_API_KEY,
    baseUrl: process.env.ACCEPTANCE_OPENAI_BASE_URL,
    model: process.env.ACCEPTANCE_OPENAI_MODEL,
  },
  {
    name: 'openai.responses',
    endpointClass: 'openai.responses',
    modelApi: 'openai.responses',
    apiKey: process.env.ACCEPTANCE_OPENAI_RESPONSE_API_KEY,
    baseUrl: process.env.ACCEPTANCE_OPENAI_RESPONSE_BASE_URL,
    model: process.env.ACCEPTANCE_OPENAI_RESPONSE_MODEL,
  },
]

let failures = 0
let ran = 0
try {
  for (const testCase of cases) {
    if (!testCase.apiKey || !testCase.baseUrl || !testCase.model) {
      console.log(`SKIP ${testCase.name}: missing acceptance env`)
      continue
    }
    ran += 1
    const base = testCase.baseUrl.replace(/\/$/u, '')
    const request = requestFor(testCase.modelApi, base, cleanModel(testCase.model), testCase.apiKey)
    const registered = gateway.registerSession({
      targetBaseUrl: base,
      sessionId: 1,
      taskId: 1,
      agentId: 1,
      runtimeType: 'codex',
      providerId: null,
      modelApi: testCase.modelApi,
      proxy: {},
    })
    if (!registered) throw new Error('gateway registration failed')
    const response = await fetch(registered.rewrittenBaseUrl + request.endpoint, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(request.body),
    })
    const body = await response.text()
    await new Promise((resolve) => setTimeout(resolve, 50))
    store.flush()
    const record = store
      .list({ since: 0, until: Date.now() + 1000, limit: 20 })
      .items.find((item) => item.endpointClass === testCase.endpointClass)
    if (!record) throw new Error('no performance recorded')
    console.log(
      `${testCase.name}: http=${record.httpStatus} outcome=${record.outcome} ` +
        `headersMs=${record.upstreamHeadersMs} firstEventMs=${record.firstModelEventMs} ` +
        `totalMs=${record.totalMs} input=${record.inputTokens} output=${record.outputTokens} ` +
        `cacheRead=${record.cacheReadTokens} reasoning=${record.reasoningTokens} ` +
        `compression=${record.responseCompression} respBytes=${record.responseBytes}`,
    )
    if (record.outcome !== 'completed' || record.firstModelEventMs === null) {
      failures += 1
      console.error(
        `FAIL ${testCase.name}: outcome=${record.outcome} firstEvent=${record.firstModelEventMs} respChars=${body.length}`,
      )
    }
  }
} finally {
  await gateway.stop()
  store.close()
  rmSync(dir, { recursive: true, force: true })
}

if (ran === 0) {
  console.log('performance gateway verify: no acceptance credentials, nothing ran')
  process.exit(0)
}
if (failures > 0) {
  console.error(`performance gateway verify: ${failures}/${ran} failed`)
  process.exit(1)
}
console.log(`performance gateway verify: ${ran}/${ran} passed`)
