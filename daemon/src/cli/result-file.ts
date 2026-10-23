import { rename, rm, writeFile } from 'node:fs/promises'

export interface CliResultFile {
  exitCode: number
  stdout: string
  stderr: string
}

/**
 * 内部选项 `--result-file <path>`：桌面端提权执行 daemon install 时，UAC 提升后的
 * 进程没有可捕获的 stdout/stderr，用结果文件拿真实退出码和错误。
 *
 * 在 Commander 解析前摘掉该选项；普通 CLI 不感知它。
 */
export function extractResultFile(argv: readonly string[]): {
  argv: string[]
  path?: string
} {
  const index = argv.indexOf('--result-file')
  if (index < 0) return { argv: [...argv] }
  const path = argv[index + 1]
  if (!path) return { argv: [...argv] }
  return {
    argv: [...argv.slice(0, index), ...argv.slice(index + 2)],
    path,
  }
}

export async function writeCliResultFile(path: string, result: CliResultFile): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(result)}\n`, 'utf8')
    await rm(path, { force: true })
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

/** 结果文件只用于桌面端读取错误；写失败不能改变安装命令本身的退出码。 */
export async function writeResultFileBestEffort(
  path: string,
  result: CliResultFile,
): Promise<void> {
  try {
    await writeCliResultFile(path, result)
  } catch (error) {
    console.error(`write result file failed: ${String(error)}`)
  }
}
