import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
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
const runtimeRoot = join(webappRoot, 'android/app/src/server/assets/runtime')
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
const manifest = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : ''
if (!manifest.split('\n').some((line) => line.startsWith('usr/lib/libandroid-shmem.so\t'))) {
  console.error('manifest has no usr/lib/libandroid-shmem.so entry; regenerate it before packaging')
  process.exit(1)
}

const destination = join(runtimeRoot, 'usr/lib/libandroid-shmem.so')
copyFileSync(shimSource, destination)
const sha256 = createHash('sha256').update(readFileSync(destination)).digest('hex')
console.log(`libandroid-shmem.so -> ${destination}`)
console.log(`sha256=${sha256}`)
