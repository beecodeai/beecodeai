/**
 * 大文件上传的输入源。
 *
 * 队列原先只吃 File，分享进来的 content:// 必须先整段读成 File（1 GB 约 5 秒、内存约 1 GB）。
 * 这里把输入抽象成「能按 offset 顺序读字节」，content:// 就能边读边传。
 *
 * content:// 走原生分片读取（ShareTarget.readShareChunk）：
 * 实测经 Capacitor 本地 HTTP 服务读 1.5 GB / 2 GB 会把 WebView 渲染进程读崩（V8 OOM），
 * 因为 Capacitor 的本地 HTTP 服务没有长度/Range 支持，整个响应体会进渲染进程。
 */
import { Capacitor, registerPlugin } from '@capacitor/core'

interface ShareTargetChunkPlugin {
  readShareChunk(options: {
    uri: string
    offset: number
    length: number
  }): Promise<{ data: string }>
  closeShareStream(options: { uri: string }): Promise<void>
}

const ShareTargetChunk = registerPlugin<ShareTargetChunkPlugin>('ShareTarget')

export interface UploadSource {
  name: string
  /** 已知大小；未知（缺失 / -1）时不允许入队，调用方先拦下。 */
  size: number
  read: (offset: number, length: number) => Promise<Uint8Array>
  close: () => void
}

/**
 * 把原生/分享载荷里的大小归一：缺失或 -1 表示未知，返回 null；0 是合法空文件，原样保留。
 */
export function normalizeSharedSize(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  if (!Number.isFinite(value) || value < 0) return null
  return value
}

export function fileSource(file: File): UploadSource {
  return {
    name: file.name,
    size: file.size,
    read: async (offset, length) =>
      new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
    close: () => undefined,
  }
}

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/**
 * content:// 源：原生按 offset 顺序读，内存只占一片。
 *
 * 原生侧缓存输入流；offset 回退（续传/重试）时重开并跳过前 offset 字节。
 */
export function contentUriSource(input: { uri: string; name: string; size: number }): UploadSource {
  let closed = false
  return {
    name: input.name,
    size: input.size,
    read: async (offset, length) => {
      const result = await ShareTargetChunk.readShareChunk({ uri: input.uri, offset, length })
      if (!result.data) return new Uint8Array(0)
      return decodeBase64(result.data)
    },
    close: () => {
      if (closed) return
      closed = true
      if (!Capacitor.isNativePlatform()) return
      void ShareTargetChunk.closeShareStream({ uri: input.uri }).catch(() => undefined)
    },
  }
}
