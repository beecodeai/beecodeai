export const runtimeProviderProfiles = Object.freeze({
  claude: 'anthropic',
  codex: 'openaiResponses',
  opencode: 'openai',
  codebuddy: 'openai',
  goose: 'openai',
  mimocode: 'deepseek',
  qwencode: 'anthropic',
  kimicode: 'anthropic',
  pi: 'openai',
  deepseekharness: 'anthropic',
})

export function assertRuntimeType(runtimeType) {
  if (!Object.hasOwn(runtimeProviderProfiles, runtimeType)) {
    throw new Error(`Unsupported runtime: ${runtimeType}`)
  }
  return runtimeType
}
