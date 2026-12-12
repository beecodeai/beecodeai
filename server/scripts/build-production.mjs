import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib'

// 版本唯一来源是 .mise.toml，读取器在 deploy；跨模块只走 CLI（不 import）。
const toolVersionsCli = fileURLToPath(new URL('../../deploy/tool-versions.mjs', import.meta.url))
const readBunVersion = () =>
  execFileSync(process.execPath, [toolVersionsCli, '--print', 'bun'], { encoding: 'utf8' }).trim()

const buildId = process.env.BEECODEAI_BUILD_ID
const outputIndex = process.argv.indexOf('--output')
const output = outputIndex >= 0 ? process.argv[outputIndex + 1] : 'dist'
// 站点 origin 在构建期确定：prod/qa 各自站点，其它代号为空（与安装器一致）。
// 显式环境变量优先，验收包用它指向 QA/本地；不新开运行期配置。
const deploymentIndex = process.argv.indexOf('--deployment')
const deployment = deploymentIndex >= 0 ? process.argv[deploymentIndex + 1] : 'prod'
// APK 运行时需要 :database 的独立 bundle、wasm 资源与构建期种子；桌面/容器构建不传这个参数。
const pgliteDbIndex = process.argv.indexOf('--pglite-db')
const pgliteDbDir = pgliteDbIndex >= 0 ? resolve(process.argv[pgliteDbIndex + 1]) : null
const siteApiOrigin = (
  process.env.BEECODEAI_SITE_API_ORIGIN ??
  (deployment === 'prod'
    ? 'https://code.ezboti.com'
    : deployment === 'qa'
      ? 'https://code-qa.ezboti.com'
      : '')
).replace(/\/+$/, '')
if (!buildId) throw new Error('BEECODEAI_BUILD_ID is required')
const outputPath = resolve(output)
const binDir = join(outputPath, 'bin')
const licensesDir = join(outputPath, 'licenses')
rmSync(binDir, { recursive: true, force: true })
rmSync(licensesDir, { recursive: true, force: true })
mkdirSync(licensesDir, { recursive: true })

const result = await Bun.build({
  entrypoints: [
    'src/index.ts',
    'src/container-healthcheck.ts',
    'src/auth-recovery.ts',
    'src/gitea-runner-token.ts',
    'src/markdown-mermaid-worker.ts',
  ],
  outdir: binDir,
  target: 'bun',
  define: {
    __BEECODEAI_BUILD_ID__: JSON.stringify(buildId),
    __BEECODEAI_SITE_API_ORIGIN__: JSON.stringify(siteApiOrigin),
  },
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}

// Mermaid 校验模块单独压缩交付：Worker 运行时解压并以 blob: 加载，主产物里不带这块。
const runnerDir = join(outputPath, '.markdown-runner')
rmSync(runnerDir, { recursive: true, force: true })
const runner = await Bun.build({
  entrypoints: ['src/markdown-mermaid-runner.ts'],
  outdir: runnerDir,
  target: 'bun',
  minify: true,
})
if (!runner.success) {
  for (const log of runner.logs) console.error(log)
  process.exit(1)
}
const runnerFile = runner.outputs.find((item) => item.kind === 'entry-point')
if (!runnerFile) throw new Error('markdown runner entry-point missing')
const compressed = brotliCompressSync(readFileSync(runnerFile.path), {
  params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
})
writeFileSync(join(binDir, 'markdown-mermaid-runner.js.br'), compressed)
rmSync(runnerDir, { recursive: true, force: true })
console.log('markdown runner', String(compressed.byteLength) + ' bytes')

const grouped = JSON.parse(
  execFileSync('bun', ['pm', 'licenses', '--json', '--prod'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  }),
)
const entries = Object.values(grouped).flat()
const rows = []
const bunLicenseDir = join(licensesDir, 'bun')
mkdirSync(bunLicenseDir, { recursive: true })
copyFileSync(new URL('./bun-license.md', import.meta.url), join(bunLicenseDir, 'LICENSE.md'))
rows.push(`| Bun | ${readBunVersion()} | MIT | LICENSE.md |`)
for (const entry of entries) {
  const name = String(entry.name)
  const version = String(entry.versions?.[0] ?? '')
  const license = String(entry.license ?? 'UNKNOWN')
  const packageDir = entry.paths?.[0]
  const targetDir = join(licensesDir, name.replaceAll('/', '__') + '@' + version)
  mkdirSync(targetDir, { recursive: true })
  const files = []
  if (packageDir && existsSync(packageDir)) {
    for (const file of readdirSync(packageDir)) {
      if (/^(licen[cs]e|notice)(\..*)?$/i.test(file)) {
        copyFileSync(join(packageDir, file), join(targetDir, file))
        files.push(file)
      }
    }
  }
  rows.push(
    '| ' +
      name +
      ' | ' +
      version +
      ' | ' +
      license +
      ' | ' +
      (files.length > 0 ? files.join(', ') : '未找到') +
      ' |',
  )
}
rows.sort()
writeFileSync(
  join(outputPath, 'THIRD-PARTY-NOTICES.md'),
  [
    '# Server 第三方组件与许可',
    '',
    '本文件由 server/scripts/build-production.mjs 从生产依赖生成。',
    '完整许可文本随包位于 licenses/ 目录；不要依赖 node_modules。',
    '',
    '| 包 | 版本 | 许可 | 随包文本 |',
    '|---|---|---|---|',
    ...rows,
    '',
  ].join('\n'),
)

/**
 * :database 的独立产物：单文件 bundle + PGlite 的 wasm/data 资源 + 构建期种子。
 *
 * 资源必须与 bundle 同目录：PGlite 用 import.meta.url 找它们，打进 APK 后没有 node_modules。
 * 种子用与 Server 完全同一套 migrateServerDatabase 生成，设备首启只复制目录、不跑 initdb
 * （initdb 真机峰值 943MiB，会触发 LMK）。
 */
async function buildPgliteDb(outDir) {
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  const bundle = await Bun.build({
    entrypoints: ['src/db/pglite-server.ts'],
    outdir: outDir,
    target: 'bun',
    naming: 'pglite-server.js',
  })
  if (!bundle.success) {
    for (const log of bundle.logs) console.error(log)
    process.exit(1)
  }
  for (const file of ['pglite.wasm', 'pglite.data', 'initdb.wasm']) {
    copyFileSync(join('node_modules/@electric-sql/pglite/dist', file), join(outDir, file))
  }

  const { PGlite } = await import('@electric-sql/pglite')
  const { PGLiteSocketServer } = await import('@electric-sql/pglite-socket')
  const { Client } = await import('pg')
  const { migrateServerDatabase } = await import('../src/db/migrations.ts')
  const temp = join(outDir, '.seed-tmp')
  rmSync(temp, { recursive: true, force: true })
  const db = new PGlite(temp)
  await db.waitReady
  const socket = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 1 })
  await socket.start()
  const client = new Client({
    connectionString: 'postgresql://postgres@127.0.0.1:' + socket.port + '/postgres',
  })
  await client.connect()
  try {
    await migrateServerDatabase(client)
    // 种子只需要 schema 与迁移记录，不需要数据；CHECKPOINT 让 WAL 落进数据目录。
    await client.query('VACUUM')
    await client.query('CHECKPOINT')
  } finally {
    await client.end()
    await socket.stop()
    await db.close()
  }
  // 种子打包成 tar.zst：tar 条目保留空目录（pg_wal/archive_status 等）与权限位，压缩交给 zstd。
  // 首启由 :database 复用 RuntimeInstaller 的现成解包（ZstdInputStream + TarArchiveInputStream）。
  // 之前是 zip 套在外层 zstd 里（压两次），手机上还要存一整份解压后的 zip。
  const seedArchive = join(outDir, 'seed.tar.zst')
  const seedTar = join(outDir, '.seed.tar')
  rmSync(seedArchive, { force: true })
  rmSync(seedTar, { force: true })
  execFileSync(
    'tar',
    [
      '--format=gnu',
      '--sort=name',
      '--mtime=@0',
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '-cf',
      seedTar,
      '.',
    ],
    { cwd: temp },
  )
  execFileSync('zstd', ['-q', '-T4', '--ultra', '-22', '--long=26', seedTar, '-o', seedArchive])
  rmSync(seedTar, { force: true })
  const seedPg = readFileSync(join(temp, 'PG_VERSION'), 'utf8').trim()
  rmSync(temp, { recursive: true, force: true })
  console.log('pglite db', outDir, 'seed pg=' + seedPg)
}

if (pgliteDbDir) await buildPgliteDb(pgliteDbDir)

console.log('built', result.outputs.map((item) => item.path).join(', '))
console.log('licenses', entries.length)
