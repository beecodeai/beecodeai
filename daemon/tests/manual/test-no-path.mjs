import { createOpencodeServer } from '@opencode-ai/sdk'

// 移除 ~/.opencode/bin 从 PATH
const origPath = process.env.PATH
const cleanedPath = origPath
  .split(':')
  .filter((p) => !p.includes('opencode'))
  .join(':')
process.env.PATH = cleanedPath

try {
  const { url } = await createOpencodeServer({ port: 0, timeout: 10000 })
  console.log('✅ SUCCESS - SDK found opencode without PATH injection:', url)
} catch (err) {
  console.log('❌ FAILED:', err.message)
}
