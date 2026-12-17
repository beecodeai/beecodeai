export const runtimeProviderProfiles = Object.freeze({
  // claude/kimicode/qwencode 的 profile 只决定协议（anthropic.messages）；其凭据/地址在
  // provider-config.mjs 中由 claudeFields 特判走 dskey / dsurl_anthropic / dsmodel（DeepSeek），
  // 不读 ACCEPTANCE_ANTHROPIC_*。
  claude: 'anthropic',
  codex: 'deepseekResponses',
  opencode: 'deepseek',
  // 小米 MiMo Chat endpoint 会把 CodeBuddy 的请求判为高风险并返回 content_filter，
  // CodeBuddy 随即用固定拒答文案顶替整轮；改用 DeepSeek 的 OpenAI 格式 endpoint。
  codebuddy: 'deepseek',
  goose: 'openai',
  mimocode: 'deepseek',
  qwencode: 'anthropic',
  kimicode: 'anthropic',
  pi: 'openai',
  deepseekharness: 'deepseek',
  antigravity: 'gemini',
})

export function assertRuntimeType(runtimeType) {
  if (!Object.hasOwn(runtimeProviderProfiles, runtimeType)) {
    throw new Error(`Unsupported runtime: ${runtimeType}`)
  }
  return runtimeType
}
