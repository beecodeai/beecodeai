import { readFile, writeFile } from 'node:fs/promises'

/**
 * 重写 Velopack 发布的 releases.windows.json：顶层 FileName 和 Assets[].FileName 必须同指
 * 实际文件。Velopack 1.3.39 的 HttpSource 只读 Assets[].FileName（src/manager.rs、
 * src/sources/http.rs），只改顶层会让更新器去请求 rename 前的旧名，得到 404。
 */
export async function rewriteWindowsFeed(releasesPath, { from, to }) {
  const releases = JSON.parse(await readFile(releasesPath, 'utf8'))
  releases.FileName = to
  if (Array.isArray(releases.Assets)) {
    for (const asset of releases.Assets) {
      if (asset && asset.FileName === from) asset.FileName = to
    }
  }
  await writeFile(releasesPath, JSON.stringify(releases, null, 2) + '\n')
}