import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 把仓库里的 libandroid-shmem（memfd 版 SysV shim）装进手机服务端 runtime assets，
 * 覆盖 Termux 的旧库。
 *
 * 为什么需要：Termux 的 PostgreSQL 二进制直接调用 libandroid_shm*；旧库依赖
 * /data/data/com.termux 的 ashmem 路径，在 App 私有目录下起不来。我们的 shim 用
 * memfd 实现，且按 16KB page 对齐。
 */
const webappRoot = dirname(dirname(fileURLToPath(import.meta.url)))
// 默认指向 Capacitor 工程的 assets 目录；服务端版打包时由 deploy/android-runtime/build.mjs 显式传入。
const runtimeIndex = process.argv.indexOf('--runtime')
const runtimeArg = runtimeIndex >= 0 ? process.argv[runtimeIndex + 1] : undefined
if (runtimeArg?.startsWith('--')) throw new Error('--runtime 需要一个目录')
const runtimeRoot = runtimeArg
  ? resolve(runtimeArg)
  : join(webappRoot, 'android/app/src/server/assets/runtime')
const shimSource = join(webappRoot, 'android/runtime/libandroid-shmem/libandroid-shmem.so')

if (!existsSync(runtimeRoot)) {
  console.error(`runtime assets not found: ${runtimeRoot}`)
  process.exit(1)
}
if (!existsSync(shimSource)) {
  console.error(`shim not found: ${shimSource} (run android/runtime/libandroid-shmem/build.sh)`)
  process.exit(1)
}

const destination = join(runtimeRoot, 'usr/lib/libandroid-shmem.so')
copyFileSync(shimSource, destination)
const sha256 = createHash('sha256').update(readFileSync(destination)).digest('hex')
console.log(`libandroid-shmem.so -> ${destination}`)
console.log(`sha256=${sha256}`)

// Pi 入口：runtime/pi 里只有 node_modules、没有 bin，daemon 按 $PREFIX/bin/pi 发现引擎并做版本检查。
// 入口建成真实软链（和 Linux 上 npm i -g 生成的 bin 软链同形），随 tar 一起进包。
const piLinkTarget = '../../pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
const piSource = join(
  runtimeRoot,
  'pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
)
if (!existsSync(piSource)) {
  console.error(`Pi 入口目标不存在：${piSource}`)
  process.exit(1)
}
const piPath = join(runtimeRoot, 'usr/bin/pi')
rmSync(piPath, { force: true })
symlinkSync(piLinkTarget, piPath)
console.log(`pi entry -> ${piLinkTarget}`)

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
