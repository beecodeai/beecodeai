import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildSignature,
  MAX_STRIPPED_BYTES,
  needsRebuild,
  NDK_MAJOR,
  parseArgs,
  parseNdkRevision,
  parsePinnedVersion,
  pickNdk,
  verifyArtifactFacts,
} from './build.mjs'

test('parsePinnedVersion 只接受 vX.Y.Z', () => {
  assert.equal(parsePinnedVersion('v1.56.1\n'), 'v1.56.1')
  assert.equal(parsePinnedVersion('  v1.53.1  '), 'v1.53.1')
  assert.throws(() => parsePinnedVersion('1.56.1'), /版本非法/)
  assert.throws(() => parsePinnedVersion(''), /版本非法/)
})

test('parseArgs 接受 --output 与 --force，拒绝未知参数', () => {
  assert.deepEqual(parseArgs([]), { output: undefined, force: false })
  const parsed = parseArgs(['--force', '--output', 'somewhere'])
  assert.equal(parsed.force, true)
  assert.match(parsed.output, /somewhere$/)
  assert.throws(() => parseArgs(['--nope']), /未知参数/)
  assert.throws(() => parseArgs(['--output']), /需要一个目录/)
})

test('parseNdkRevision 读 Pkg.Revision', () => {
  const text = 'Pkg.Desc = Android NDK\nPkg.Revision = 27.1.12297006\n'
  assert.equal(parseNdkRevision(text), '27.1.12297006')
  assert.equal(parseNdkRevision('Pkg.Desc = Android NDK\n'), undefined)
})

test('pickNdk 只认 NDK_MAJOR，多个补丁版本取最高', () => {
  const entries = [
    { path: '/ndk/26.3.11579264', revision: '26.3.11579264' },
    { path: '/ndk/27.0.12077973', revision: '27.0.12077973' },
    { path: '/ndk/27.1.12297006', revision: '27.1.12297006' },
  ]
  assert.equal(pickNdk(entries)?.revision, '27.1.12297006')
  assert.equal(pickNdk([{ path: '/ndk/26.3.11579264', revision: '26.3.11579264' }]), undefined)
  assert.equal(NDK_MAJOR, 27)
})

test('needsRebuild：真实 build-info 形状下能复用，NDK/tarball 变化才重编', () => {
  const signature = buildSignature({
    version: 'v1.56.1',
    sourceSha256: 'aaa',
    ndkRevision: '27.1.12297006',
    rustChannel: '1.98.1',
  })
  const buildInfo = (overrides = {}) => ({
    signature: { ...signature, ...overrides },
    sizeBytes: 48043608,
    gzipBytes: 22020096,
    sha256: 'deadbeef',
    builtAt: '2026-11-01T08:00:00.000Z',
  })

  // build-info.json 里还有体积/sha256/构建时间，不能因为这些字段不同就重编。
  assert.equal(
    needsRebuild({ force: false, outputExists: true, previousBuildInfo: buildInfo(), signature }),
    false,
  )
  assert.equal(
    needsRebuild({
      force: false,
      outputExists: true,
      previousBuildInfo: buildInfo({ ndkRevision: '27.2.00000000' }),
      signature,
    }),
    true,
  )
  assert.equal(
    needsRebuild({
      force: false,
      outputExists: true,
      previousBuildInfo: buildInfo({ sourceSha256: 'bbb' }),
      signature,
    }),
    true,
  )
  assert.equal(
    needsRebuild({ force: false, outputExists: false, previousBuildInfo: buildInfo(), signature }),
    true,
  )
  assert.equal(
    needsRebuild({ force: false, outputExists: true, previousBuildInfo: undefined, signature }),
    true,
  )
  assert.equal(
    needsRebuild({ force: true, outputExists: true, previousBuildInfo: buildInfo(), signature }),
    true,
  )
})

test('verifyArtifactFacts：合格产物没有问题，越界逐条报出', () => {
  const good = {
    machine: 'AArch64',
    elfType: 'DYN (Position-Independent Executable file)',
    interpreter: '/system/bin/linker64',
    needed: ['libdl.so', 'libm.so', 'libc.so'],
    sizeBytes: 48 * 1024 * 1024,
    version: 'v1.56.1',
    hasVersionString: true,
    loadAligns: [0x4000, 0x4000, 0x4000],
  }
  assert.deepEqual(verifyArtifactFacts(good), [])
  // 共享库没有 PT_INTERP（interpreter 为空）同样是合格产物。
  assert.deepEqual(verifyArtifactFacts({ ...good, interpreter: '' }), [])

  const bad = {
    ...good,
    machine: 'Advanced Micro Devices X86-64',
    elfType: 'EXEC (Executable file)',
    interpreter: '/lib/ld-linux-aarch64.so.1',
    needed: ['libc.so', 'libgcc_s.so.1'],
    sizeBytes: MAX_STRIPPED_BYTES + 1,
    hasVersionString: false,
    loadAligns: [0x1000],
  }
  const problems = verifyArtifactFacts(bad).join('\n')
  assert.match(problems, /machine/)
  assert.match(problems, /PIE/)
  assert.match(problems, /interpreter/)
  assert.match(problems, /libgcc_s\.so\.1/)
  assert.match(problems, /护栏/)
  assert.match(problems, /版本串/)
  assert.match(problems, /16 KB 对齐/)
})
