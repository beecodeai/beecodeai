// 只读 CLI：把引擎清单、最新版本探测和版本化安装命令以 JSON 输出给其它模块。
//
// 跨模块边界只走子进程 / CLI（见 print-runtime-catalog.mjs 的说明与
// webapp/tests/e2e/system-boundaries.test.mjs）：deploy/engine-compat 的每日兼容性
// 检测通过这个入口取值，不 import daemon 源码。这里只打印数据，不改任何状态。
//
// 用法：
//   bun daemon/scripts/engine-compat-support.mjs engines
//   bun daemon/scripts/engine-compat-support.mjs versions <id> [<id>...]
//   bun daemon/scripts/engine-compat-support.mjs install <platform> <id> <version>
import { ENGINE_INSTALL_CATALOG, installCommandFor } from '../src/runtime/engine-install-catalog.js'
import { detectMusl, resolveLatestEngineVersion } from '../src/runtime/engine-latest-version.ts'
import { MANAGED_RUNTIME_MANIFEST } from '../src/runtime/managed-runtime-manifest.js'

/** 引擎集合与产品实际安装的 Runtime 完全一致：多一个少一个都会漏测或白测。 */
const ENGINE_IDS = Object.keys(MANAGED_RUNTIME_MANIFEST)

async function fetchJson(url, timeoutMs) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`GET ${url} -> ${response.status}`)
  return await response.json()
}

async function fetchText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`GET ${url} -> ${response.status}`)
  return await response.text()
}

const [command, ...args] = process.argv.slice(2)

if (command === 'engines') {
  const engines = ENGINE_IDS.map((id) => ({
    id,
    command: MANAGED_RUNTIME_MANIFEST[id].command,
    // 安装形态决定能不能钉版本：脚本类安装器（curl | bash）不接受版本参数。
    kind: ENGINE_INSTALL_CATALOG[id]?.kind,
    installable: Object.hasOwn(ENGINE_INSTALL_CATALOG, id),
  }))
  process.stdout.write(`${JSON.stringify({ engines })}\n`)
} else if (command === 'versions') {
  if (args.length === 0) throw new Error('versions 需要至少一个引擎 id')
  const versions = {}
  await Promise.all(
    args.map(async (id) => {
      try {
        versions[id] = {
          version: await resolveLatestEngineVersion(
            id,
            { fetchJson, fetchText },
            { platform: process.platform, arch: process.arch, musl: detectMusl() },
          ),
        }
      } catch (error) {
        versions[id] = { error: error instanceof Error ? error.message : String(error) }
      }
    }),
  )
  process.stdout.write(`${JSON.stringify({ versions })}\n`)
} else if (command === 'install') {
  const [platform, id, version] = args
  if (!platform || !id) throw new Error('install 需要 <platform> <id> [version]')
  process.stdout.write(`${JSON.stringify({ command: installCommandFor(platform, id, version) })}\n`)
} else {
  throw new Error('用法: engines | versions <id...> | install <platform> <id> [version]')
}
