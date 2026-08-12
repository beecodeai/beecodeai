import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const forbiddenTokens = [
  'DAEMON_URL',
  'BEECODEAI_DAEMON_URL',
  'PLAYWRIGHT_DAEMON_HOST',
  'getDaemonUrl',
  'setDaemonUrl',
  'clearDaemonUrl',
  'client.daemon',
  'useDaemonStore',
  'DaemonModule',
  'daemon-store',
  '/api/status',
  '?daemon=',
]
const forbiddenPatterns = [
  { label: 'legacy WebSocket path /ws/stream', pattern: /(?<!\/api)\/ws\/stream/ },
  {
    label: 'legacy /daemon product route',
    pattern: /(?:path\s*=\s*["']\/daemon["']|(?:navigate|href)\s*\(\s*["']\/daemon["'])/,
  },
  {
    label: 'hard-coded Daemon business URL',
    pattern: /https?:\/\/(?:daemon|localhost:\d+|127\.0\.0\.1:\d+)\/api\//,
  },
]
const allow = new Map([['tests/unit/services/server-url.test.ts', ['DAEMON_URL', '?daemon=']]])
const files = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'tests'],
  { encoding: 'utf8' },
)
  .trim()
  .split('\n')
  .filter(Boolean)
const violations = []
for (const file of files) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    continue
  }
  for (const token of forbiddenTokens) {
    if (text.includes(token) && !allow.get(file)?.includes(token))
      violations.push(`${file}: ${token}`)
  }
  for (const { label, pattern } of forbiddenPatterns) {
    if (pattern.test(text)) violations.push(`${file}: ${label}`)
  }
}
if (violations.length > 0) {
  console.error(`Server-only boundary violations:\n${violations.join('\n')}`)
  process.exit(1)
}
console.log(`Server-only boundary passed across ${files.length} source/test files.`)
