import type { UsageSource } from '@/lib/sdk/modules/usage'

export const SOURCE_LABELS: Record<UsageSource, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  goose: 'Goose',
  pi: 'Pi',
  qwen: 'Qwen Code',
  kimi: 'Kimi Code',
  deepseekharness: 'DeepSeek Harness',
}
