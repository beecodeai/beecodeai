import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CACHE_DIR, execFileAsync } from './exec-utils'
import { buildForeignCommandInvocation, coreutilPath } from './login-shell'

let cowSupported: boolean | null = null

/**
 * macOS 的 CoW 是 APFS clonefile（cp -c）。用 df -P 取目标路径所在设备，
 * 再在 mount 输出里按设备找文件系统类型；只匹配英文 token apfs，
 * 避免非英文 locale 下的本地化误判。
 */
export function parseDarwinCloneSupport(dfOutput: string, mountOutput: string): boolean {
  const device = dfOutput.trim().split('\n')[1]?.trim().split(/\s+/)[0]
  if (!device) return false
  const line = mountOutput.split('\n').find((row) => row.startsWith(`${device} `))
  const match = line ? /\(([^,)]+)/.exec(line) : null
  return match?.[1] === 'apfs'
}

export async function detectCoWSupport(): Promise<boolean> {
  if (cowSupported !== null) return cowSupported

  await mkdir(CACHE_DIR, { recursive: true })
  if (process.platform === 'darwin') {
    try {
      const [df, mount] = await Promise.all([
        execFileAsync('/bin/df', ['-P', CACHE_DIR]),
        execFileAsync('/sbin/mount', []),
      ])
      cowSupported = parseDarwinCloneSupport(df.stdout, mount.stdout)
    } catch {
      cowSupported = false
    }
    return cowSupported
  }
  if (process.platform === 'win32') {
    cowSupported = false
    return false
  }

  const testFile = join(CACHE_DIR, '.cow-test')
  const copyFile = `${testFile}.copy`
  try {
    await writeFile(testFile, 'beecodeai-cow-probe\n')
    const invocation = buildForeignCommandInvocation(process.platform, coreutilPath('cp'), [
      '--reflink=always',
      testFile,
      copyFile,
    ])
    await execFileAsync(invocation.executable, invocation.args)
    cowSupported = true
  } catch {
    cowSupported = false
  } finally {
    await rm(testFile, { force: true }).catch(() => undefined)
    await rm(copyFile, { force: true }).catch(() => undefined)
  }

  return cowSupported
}
