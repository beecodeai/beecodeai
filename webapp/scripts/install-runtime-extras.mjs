import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 给手机服务端 runtime assets 补上 Pi 入口，并把 etc 里写死的 Termux 路径改成 $PREFIX/$HOME。
 *
 * 两件事都是装进 App 私有目录后才成立的：Pi 在 runtime/pi 里只有 node_modules、没有 bin；
 * Termux 的 shell 启动文件写死了 /data/data/com.termux/files/{usr,home}。
 */
const webappRoot = dirname(dirname(fileURLToPath(import.meta.url)))
// 默认指向 Capacitor 工程的 assets 目录；服务端版打包时由 deploy/android-runtime/build.mjs 显式传入。
const runtimeIndex = process.argv.indexOf('--runtime')
const runtimeArg = runtimeIndex >= 0 ? process.argv[runtimeIndex + 1] : undefined
if (runtimeArg?.startsWith('--')) throw new Error('--runtime 需要一个目录')
const runtimeRoot = runtimeArg
  ? resolve(runtimeArg)
  : join(webappRoot, 'android/app/src/server/assets/runtime')

if (!existsSync(runtimeRoot)) {
  console.error(`runtime assets not found: ${runtimeRoot}`)
  process.exit(1)
}

// 安卓版的版本探测、RPC 和手工执行 pi 共用这个入口，不改 npm 包的 Node shebang。
const piCli = 'pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
const piSource = join(runtimeRoot, piCli)
if (!existsSync(piSource)) {
  console.error(`Pi 入口目标不存在：${piSource}`)
  process.exit(1)
}
const piPath = join(runtimeRoot, 'usr/bin/pi')
rmSync(piPath, { force: true })
// 从自身位置找内置 Bun，不让任务 cwd 的 Bun 配置、.env 或自动安装改变现有启动行为。
writeFileSync(
  piPath,
  `#!/system/bin/sh
bin_dir=\${0%/*}
exec "$bin_dir/bun" run --config=/dev/null --no-env-file --no-install "$bin_dir/../../${piCli}" "$@"
`,
  { mode: 0o755 },
)
console.log(`pi entry -> bundled Bun + ${piCli}`)

// Termux 的 shell 启动文件写死了 /data/data/com.termux/files/{usr,home}；
// 装进 App 私有目录后这些路径不存在，登录 shell 会丢 PATH。改成 $PREFIX/$HOME。
const etcRoot = join(runtimeRoot, 'usr/etc')
const rewritePrefixes = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) rewritePrefixes(full)
    else if (entry.isFile()) {
      const text = readFileSync(full, 'utf8')
      if (!text.includes('/data/data/com.termux/files/')) continue
      writeFileSync(
        full,
        text
          .replaceAll('/data/data/com.termux/files/usr', '$PREFIX')
          .replaceAll('/data/data/com.termux/files/home', '$HOME'),
      )
    }
  }
}
rewritePrefixes(etcRoot)
console.log('runtime etc: termux prefixes rewritten')
