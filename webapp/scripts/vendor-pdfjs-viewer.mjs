#!/usr/bin/env node
/**
 * 从官方 PDF.js release 下载 legacy-dist.zip，校验 sha256，抽取「viewer 应用」子集，
 * 重新打包成 webapp/vendor/pdfjs-viewer/viewer-web.tar.gz 并生成 VERSION。
 *
 * 用途：PDF.js 版本升级时，可复现地重建 vendored 归档。
 *   node scripts/vendor-pdfjs-viewer.mjs
 *
 * 依赖：unzip（解官方 zip）、tar（打包，devDependency）。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as tar from 'tar'
import {
  ARCHIVE_PATH,
  PDFJS_VERSION,
  UPSTREAM_SHA256,
  UPSTREAM_URL,
  UPSTREAM_ZIP,
  VENDOR_DIR,
  VIEWER_SUBSET,
} from './pdfjs-viewer-config.mjs'

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

async function main() {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pdfjs-viewer-'))
  const zipPath = path.join(tmp, UPSTREAM_ZIP)
  const extractDir = path.join(tmp, 'extract')
  const staging = path.join(tmp, 'staging')
  try {
    console.log('downloading', UPSTREAM_URL)
    const response = await fetch(UPSTREAM_URL, { redirect: 'follow' })
    if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`)
    const buffer = Buffer.from(await response.arrayBuffer())
    const actual = sha256(buffer)
    if (actual !== UPSTREAM_SHA256) {
      throw new Error(`sha256 mismatch: expected ${UPSTREAM_SHA256}, got ${actual}`)
    }
    await fsp.writeFile(zipPath, buffer)

    execFileSync('unzip', ['-o', '-q', zipPath, '-d', extractDir])

    for (const rel of VIEWER_SUBSET) {
      const from = path.join(extractDir, rel)
      const to = path.join(staging, rel)
      if (!fs.existsSync(from)) throw new Error(`subset entry missing in upstream zip: ${rel}`)
      await fsp.mkdir(path.dirname(to), { recursive: true })
      await fsp.cp(from, to, { recursive: true })
    }

    const version = {
      pdfjsVersion: PDFJS_VERSION,
      upstream: UPSTREAM_ZIP,
      source: UPSTREAM_URL,
      upstreamSha256: UPSTREAM_SHA256,
      generatedBy: 'scripts/vendor-pdfjs-viewer.mjs',
    }
    await fsp.writeFile(path.join(staging, 'VERSION'), `${JSON.stringify(version, null, 2)}\n`)

    await fsp.mkdir(VENDOR_DIR, { recursive: true })
    await tar.c(
      {
        gzip: true,
        cwd: staging,
        file: ARCHIVE_PATH,
        portable: true,
        mtime: new Date('2024-12-31T00:00:00Z'),
      },
      ['web', 'LICENSE', 'VERSION'],
    )
    console.log('wrote', path.relative(process.cwd(), ARCHIVE_PATH))
    console.log('archive sha256', sha256(await fsp.readFile(ARCHIVE_PATH)))
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
