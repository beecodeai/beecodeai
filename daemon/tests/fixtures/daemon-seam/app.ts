import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Hono } from 'hono'
import { buildApp } from '../../../src/app-builder'
import { createRouter } from '../../../src/router-setup'
import { SessionStreamBuffer } from '../../../src/session/buffer'
import { SessionMessageWriter } from '../../../src/session/message-store/sqlite-store'
import { SessionRegistry } from '../../../src/session/registry'
import { SessionManager } from '../../../src/session-manager/session-manager'

/**
 * Server 侧 seam 期望（server/tests/fixtures/seam-payload.ts）经 spawn env 传入；
 * daemon 夹具不再 import server 模块。大流生成器与 server 的 digest oracle 是两个独立实现，
 * 规则必须一致：第 i 字节 = i % 251。
 */
const SEAM_LARGE_CHUNK_BYTES = 64 * 1024
const SEAM_SESSION_ID = Number(requiredEnv('SEAM_SESSION_ID'))
const SEAM_BINARY_PAYLOAD = requiredEnv('SEAM_BINARY_PAYLOAD')
const SEAM_LARGE_PATH = requiredEnv('SEAM_LARGE_PATH')

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`missing env ${name}`)
  return value
}

function seamLargeStream(sizeBytes: number, onCancel?: () => void): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= sizeBytes) {
        controller.close()
        return
      }
      const length = Math.min(SEAM_LARGE_CHUNK_BYTES, sizeBytes - offset)
      const chunk = Buffer.allocUnsafe(length)
      for (let index = 0; index < length; index += 1) chunk[index] = (offset + index) % 251
      offset += length
      controller.enqueue(chunk)
    },
    cancel() {
      onCancel?.()
    },
  })
}

export interface SeamAppOptions {
  computerId: number
  instanceId: string
  computerToken: string
  /** 覆盖 `computer/verify` 的身份应答，用于制造 probe 失败；缺省与 instanceId 一致。 */
  verifyInstanceId?: string
  /** >0 时 /seam/large.bin 返回确定性大流；否则走固定小二进制。 */
  largeBytes?: number
  onLargeStreamCancel?: () => void
}

export interface SeamApp {
  app: Hono
  cleanup(): void
}

/** PR1/PR2 共用的真实 Hono app：真实 router、真实 message store、真实 workfile 路由。 */
export function buildSeamApp(options: SeamAppOptions): SeamApp {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-seam-'))
  const storePath = join(dir, 'session.sqlite')
  const writer = new SessionMessageWriter(SEAM_SESSION_ID, storePath)
  writer.append(
    {
      runtimeType: 'claude',
      kind: 'raw',
      contentType: 'user_prompt',
      refSeq: null,
      content: '{}',
    },
    [
      {
        runtimeType: 'claude',
        kind: 'normalized',
        contentType: 'user_prompt',
        refSeq: null,
        content: JSON.stringify({ text: 'seam-replay' }),
      },
    ],
  )
  const buffer = new SessionStreamBuffer(SEAM_SESSION_ID)
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const manager = new SessionManager({
    prepare: async () => ({ close: async () => undefined, status: () => 'idle' }),
    resolveMessageStorePath: async () => storePath,
    resolveLiveBuffer: () => buffer,
  })
  const binary = Buffer.from(SEAM_BINARY_PAYLOAD, 'utf8')
  const largeBytes = options.largeBytes ?? 0
  const router = createRouter({
    sessionManager: manager,
    getComputerIdentity: () => ({
      computerId: options.computerId,
      instanceId: options.verifyInstanceId ?? options.instanceId,
    }),
    workfileOperations: {
      validate: async (candidatePath) => ({
        canonicalPath: candidatePath,
        filename: candidatePath === SEAM_LARGE_PATH ? 'large.bin' : 'file.bin',
      }),
      open: async (canonicalPath) => {
        if (canonicalPath === SEAM_LARGE_PATH && largeBytes > 0) {
          return {
            stream: seamLargeStream(largeBytes, options.onLargeStreamCancel),
            sizeBytes: largeBytes,
          }
        }
        return { stream: new Blob([binary]).stream(), body: binary, sizeBytes: binary.length }
      },
    },
  })
  const app = buildApp({
    registry,
    router,
    instanceId: options.instanceId,
    sessionManager: manager,
    getComputerConfig: () => ({
      computerId: options.computerId,
      serverUrl: 'http://127.0.0.1:1',
      computerToken: options.computerToken,
    }),
  })
  return {
    app,
    cleanup() {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* best-effort temp cleanup */
      }
    },
  }
}
