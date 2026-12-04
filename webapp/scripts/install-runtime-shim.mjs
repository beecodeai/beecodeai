import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 把仓库里的 libandroid-shmem（memfd 版 SysV shim）装进手机服务端 runtime assets，
 * 覆盖 Termux 的旧库。
 *
 * 为什么需要：Termux 的 PostgreSQL 二进制直接调用 libandroid_shm*；旧库依赖
 * /data/data/com.termux 的 ashmem 路径，在 App 私有目录下起不来。我们的 shim 用
 * memfd 实现，且按 16KB page 对齐。
 *
 * manifest 不用改：这个路径已经在 manifest 里（普通文件、非可执行）。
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

const manifestPath = join(runtimeRoot, 'manifest.txt')
let manifest = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : ''
if (!manifest.split('\n').some((line) => line.startsWith('usr/lib/libandroid-shmem.so\t'))) {
  console.error('manifest has no usr/lib/libandroid-shmem.so entry; regenerate it before packaging')
  process.exit(1)
}

const destination = join(runtimeRoot, 'usr/lib/libandroid-shmem.so')
copyFileSync(shimSource, destination)
const sha256 = createHash('sha256').update(readFileSync(destination)).digest('hex')
console.log(`libandroid-shmem.so -> ${destination}`)
console.log(`sha256=${sha256}`)

// Pi 入口：runtime/pi 里只有 node_modules、没有 bin，daemon 按 $PREFIX/bin/pi 发现引擎并做版本检查。
// APK 资产不保存链接，入口写成清单的 LINK 行、安装时创建软链——和 Linux 上 npm i -g 生成的
// bin 软链同形（pi 的 package.json bin 就是 dist/bundle/cli.js）。
const piLinkTarget = '../../pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
const piLinkLine = `LINK:usr/bin/pi\t${piLinkTarget}`
// 两个 manifest 条目一起改、只写一次；否则先后两次写入会互相覆盖（pi 条目曾因此丢失）。
const manifestLines = manifest.split('\n')
// 旧包里 usr/bin/pi 是普通文件；换成软链时不能留下文件条目，安装器会把它当资产解包。
const stalePiLine = manifestLines.some((line) => line === 'usr/bin/pi\t1' || line === 'usr/bin/pi')
const needsPiLink = !manifestLines.includes(piLinkLine)
// daemon 的 resolveSelfInvocation 会找 ../cli/index.js；APK 不能带符号链接，
// 用 manifest 的 LINK 条目在安装时创建。
const needsCliLink = !manifestLines.includes('LINK:cli/index.js')
if (needsPiLink || needsCliLink || stalePiLine) {
  const lines = manifestLines.filter((line) => line !== 'usr/bin/pi\t1' && line !== 'usr/bin/pi')
  if (needsCliLink) lines.unshift('LINK:cli/index.js\t../daemon/index.js')
  if (needsPiLink) {
    const linkIndex = lines.findIndex((line) => line.startsWith('LINK:'))
    if (linkIndex >= 0) lines.splice(linkIndex, 0, piLinkLine)
    else lines.push(piLinkLine)
  }
  manifest = lines.join('\n')
  writeFileSync(manifestPath, manifest)
  console.log(`manifest: pi-link=${needsPiLink} cli=${needsCliLink}`)
}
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
