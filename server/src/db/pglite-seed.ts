import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/**
 * 构建期种子里的目录清单。
 *
 * APK 的运行时资产只能带文件与链接（manifest 也是按文件登记的），空目录会在打包/安装时丢失：
 * PostgreSQL 数据目录里 `pg_wal/archive_status`、`pg_stat_tmp` 这类空目录是启动必需的。
 * 所以构建时把目录树写进 `seed-dirs.txt`，首启复制种子后按清单重建目录。
 */
export function listDirectories(root: string): string[] {
  const result: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const absolute = join(dir, entry.name)
      result.push(relative(root, absolute).split(sep).join('/'))
      walk(absolute)
    }
  }
  walk(root)
  return result.sort()
}

export function writeSeedDirectories(seedDir: string, outputFile: string): void {
  writeFileSync(outputFile, listDirectories(seedDir).join('\n') + '\n')
}

export function restoreSeedDirectories(dataDir: string, listFile: string): void {
  const content = readFileSync(listFile, 'utf8')
  for (const line of content.split('\n')) {
    const path = line.trim()
    if (path) mkdirSync(join(dataDir, path), { recursive: true })
  }
}
