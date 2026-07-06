/**
 * Kimi Code SDK 事件字段验证脚本
 *
 * 用途：用真实 API key 跑一次 createSession → prompt，打印每个 event 的实际 JSON 字段，
 * 确认/修正 converter.ts 中的字段名假设。
 *
 * 用法：
 *   KIMI_API_KEY=sk-xxx node tests/manual/test-kimicode-events.mjs
 *
 * 或使用 Anthropic/OpenAI provider：
 *   ANTHROPIC_API_KEY=sk-ant-xxx \
 *     ANTHROPIC_MODEL=mimo-v2.5-pro \
 *     ANTHROPIC_BASE_URL=https://api.moonshot.ai/v1 \
 *     node tests/manual/test-kimicode-events.mjs --provider anthropic
 */

// dynamic import: 避免 daemon zod v3 冲突
const sdk = await import('@botiverse/kimi-code-sdk')

const provider = process.argv.includes('--anthropic')
  ? 'anthropic'
  : process.argv.includes('--openai')
    ? 'openai'
    : 'kimi'

// ── 配置 env ──────────────────────────────────────────────────────────
if (provider === 'anthropic') {
  process.env.KIMI_MODEL_PROVIDER_TYPE = 'anthropic'
  process.env.KIMI_MODEL_API_KEY =
    process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || ''
  process.env.KIMI_MODEL_BASE_URL = process.env.ANTHROPIC_BASE_URL || ''
  process.env.KIMI_MODEL_NAME = process.env.ANTHROPIC_MODEL || ''
} else if (provider === 'openai') {
  process.env.KIMI_MODEL_PROVIDER_TYPE = 'openai'
  process.env.KIMI_MODEL_API_KEY = process.env.OPENAI_API_KEY || ''
  process.env.KIMI_MODEL_BASE_URL = process.env.OPENAI_BASE_URL || ''
  process.env.KIMI_MODEL_NAME = process.env.OPENAI_MODEL || ''
} else {
  process.env.KIMI_MODEL_PROVIDER_TYPE = 'kimi'
  process.env.KIMI_MODEL_API_KEY = process.env.KIMI_API_KEY || ''
  process.env.KIMI_MODEL_NAME = process.env.KIMI_MODEL || 'kimi-for-coding'
}

if (!process.env.KIMI_MODEL_API_KEY) {
  console.error('Error: No API key. Set KIMI_API_KEY or ANTHROPIC_API_KEY or OPENAI_API_KEY.')
  process.exit(1)
}

console.log(`Provider: ${provider}`)
console.log(`Model: ${process.env.KIMI_MODEL_NAME}`)
console.log(`Base URL: ${process.env.KIMI_MODEL_BASE_URL || '(default)'}`)
console.log('')

// ── 创建 harness + session ────────────────────────────────────────────
console.log('Creating harness...')
const harness = sdk.createKimiHarness({})

console.log('Creating session...')
const session = await harness.createSession({
  workDir: process.cwd(),
  model: process.env.KIMI_MODEL_NAME,
  permission: 'yolo',
})

console.log(`Session created: ${session.id}`)
console.log('')

// ── 订阅事件并打印字段 ───────────────────────────────────────────────
let eventCount = 0
const printedTypes = new Set()

const unsub = session.onEvent((event) => {
  eventCount++

  const type = event?.type || '(no type)'

  // 每种 type 只打印前 2 次（含完整字段）
  if (printedTypes.has(type)) return
  printedTypes.add(type)

  console.log(`--- Event #${eventCount} ---`)
  console.log(`type: ${type}`)

  // 打印所有字段（用于确认 converter 假设）
  for (const [key, value] of Object.entries(event)) {
    if (key === 'type') continue
    const valStr =
      typeof value === 'string'
        ? value.length > 200
          ? `"${value.slice(0, 200)}..." (${value.length} chars)`
          : JSON.stringify(value)
        : JSON.stringify(value).slice(0, 300)
    console.log(`  ${key}: ${valStr}`)
  }
  console.log('')
})

// 自动 approve
session.setApprovalHandler(() => ({ decision: 'approved' }))

// ── 发 prompt ─────────────────────────────────────────────────────────
console.log('Sending prompt: "List files in current directory"')
console.log('')

await session.prompt('List files in current directory')

// 等一会儿让事件流完
await new Promise((resolve) => setTimeout(resolve, 10000))

// ── getUsage ───────────────────────────────────────────────────────────
try {
  const usage = await session.getUsage()
  console.log('--- Usage ---')
  console.log(JSON.stringify(usage, null, 2))
} catch (e) {
  console.log('getUsage failed:', e.message)
}

console.log('')
console.log(`Total events received: ${eventCount}`)
console.log(`Unique event types: ${[...printedTypes].join(', ')}`)

// ── cleanup ────────────────────────────────────────────────────────────
unsub()
await session.close()
await harness.close()

console.log('Done.')
