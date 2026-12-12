// 只读 CLI：把 daemon 持有的引擎安装目录与运行时清单以 JSON 输出给其它模块。
//
// 跨模块边界只走子进程 / CLI（见 webapp/tests/e2e/system-boundaries.test.mjs）：
// deploy 的 APK 资产构建、provision 的 shell 生成与相关单测都通过这个入口取值，
// 不再 import daemon 的源码。这里只打印数据，不改任何状态。
import { ENGINE_INSTALL_CATALOG, installCommandFor } from '../src/runtime/engine-install-catalog.js'
import { MANAGED_RUNTIME_MANIFEST } from '../src/runtime/managed-runtime-manifest.js'

const platforms = ['linux', 'darwin', 'win32', 'android']

const catalog = {}
const commands = {}
const manifest = {}
for (const [toolId, entry] of Object.entries(ENGINE_INSTALL_CATALOG)) {
  catalog[toolId] = {
    kind: entry.kind,
    version: entry.version ?? null,
    command: entry.command ?? null,
  }
  commands[toolId] = {}
  for (const platform of platforms) commands[toolId][platform] = installCommandFor(platform, toolId)
  manifest[toolId] = { command: MANAGED_RUNTIME_MANIFEST[toolId]?.command ?? null }
}

process.stdout.write(JSON.stringify({ catalog, commands, manifest }) + '\n')
