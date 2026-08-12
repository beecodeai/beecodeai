/**
 * Upload handler — 文件上传（统一接口，支持任意文件类型）
 *
 * POST /api/upload
 * Content-Type: multipart/form-data
 * Body: { file: File }
 *
 * 响应: { path: string }
 * path 格式: {yyyymmdd}/{uuidv7}.{ext}
 *
 * 存储路径: ~/.beecodeai/uploads/{yyyymmdd}/{uuidv7}.{ext}
 */

import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join } from 'node:path'
import Busboy from 'busboy'
import type { Context as HonoContext } from 'hono'
import { v7 as uuidv7 } from 'uuid'
import { getBeecodeaiDir, getUploadMaxBytes } from '../env-config'

const MEBIBYTE = 1024 * 1024
const MAX_MULTIPART_OVERHEAD_BYTES = 64 * 1024

function maxSizeMessage(maxBytes: number): string {
  return `附件超过 ${Math.ceil(maxBytes / MEBIBYTE)} MiB 上限；请减小文件或设置 BEECODEAI_UPLOAD_MAX_BYTES 后重试`
}

function writeNodeJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  requestId: string,
): void {
  if (res.destroyed || res.headersSent || res.writableEnded) return
  res.writeHead(status, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'X-Request-Id',
    'Content-Type': 'application/json',
    'X-Request-Id': requestId,
  })
  res.end(JSON.stringify(body))
}

/** 获取今天的日期目录名 (yyyymmdd) */
function getTodayDir(): string {
  const now = new Date()
  const y = now.getFullYear().toString()
  const m = (now.getMonth() + 1).toString().padStart(2, '0')
  const d = now.getDate().toString().padStart(2, '0')
  return `${y}${m}${d}`
}

/** 从 MIME 类型获取文件扩展名（回退用，仅在文件名无扩展名时使用） */
function getExtFromMime(mimeType: string): string {
  const map: Record<string, string> = {
    // 图片
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
    // 文本
    'text/plain': 'txt',
    'text/markdown': 'md',
    'text/html': 'html',
    'text/css': 'css',
    'text/javascript': 'js',
    'text/csv': 'csv',
    'text/yaml': 'yaml',
    'text/x-python': 'py',
    'text/x-typescript': 'ts',
    // 文档
    'application/json': 'json',
    'application/pdf': 'pdf',
    'application/xml': 'xml',
    'application/zip': 'zip',
    'application/gzip': 'gz',
    'application/x-tar': 'tar',
    'application/typescript': 'ts',
    'application/x-python-code': 'py',
  }
  return map[mimeType] ?? 'bin'
}

/**
 * 从原始文件名推断扩展名（首选，因为文件名来自用户本地文件系统，最可靠）。
 * 后端自行从文件名提取，不依赖前端传 name。
 */
export function getExtFromName(name: string): string {
  const ext = extname(name).toLowerCase().slice(1)
  // 过滤掉过长的、不合理的扩展名
  if (ext && ext.length <= 10 && /^[a-zA-Z0-9]+$/.test(ext)) {
    return ext
  }
  return 'bin'
}

export async function handleUpload(c: HonoContext): Promise<Response> {
  try {
    const body = await c.req.parseBody()
    const file = body.file

    if (!file || !(file instanceof File)) {
      return Response.json({ code: 'InvalidParams', message: '缺少 file 参数' }, { status: 400 })
    }

    // 生成文件路径：优先用文件名扩展名（最可靠），MIME 仅作回退
    const todayDir = getTodayDir()
    const ext = getExtFromName(file.name)
    const finalExt = ext !== 'bin' ? ext : getExtFromMime(file.type)
    const filename = `${uuidv7()}.${finalExt}`
    const relativePath = `${todayDir}/${filename}`

    // 确保目录存在
    const uploadDir = join(getBeecodeaiDir(), 'uploads', todayDir)
    await mkdir(uploadDir, { recursive: true })

    // 保存文件
    const filePath = join(uploadDir, filename)
    const buffer = Buffer.from(await file.arrayBuffer())
    await writeFile(filePath, buffer)

    console.log(`[upload] saved: ${relativePath} (${buffer.length} bytes)`)

    return Response.json({ path: relativePath }, { status: 200 })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Upload failed'
    console.error(`[upload] error: ${message}`)
    return Response.json({ code: 'InternalError', message }, { status: 500 })
  }
}

/**
 * Node HTTP 专用的 multipart 流式上传。
 *
 * `http-bridge` 的普通 RPC 路径会聚合 request body（上限 10 MiB）；上传必须在
 * 聚合前处理，避免大文件在内存中出现完整副本。文件先写入临时路径，只有 parser
 * 完整结束且写入成功后才原子 rename 到可引用路径。
 */
export async function handleStreamUpload(
  req: IncomingMessage,
  res: ServerResponse,
  requestId: string,
): Promise<void> {
  const maxBytes = getUploadMaxBytes()
  const declaredLength = Number(req.headers['content-length'])
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes + MAX_MULTIPART_OVERHEAD_BYTES) {
    req.resume()
    writeNodeJson(
      res,
      413,
      { code: 'PayloadTooLarge', message: maxSizeMessage(maxBytes), max_bytes: maxBytes },
      requestId,
    )
    return
  }

  const contentType = req.headers['content-type']
  if (!contentType?.toLowerCase().startsWith('multipart/form-data')) {
    req.resume()
    writeNodeJson(
      res,
      400,
      { code: 'InvalidParams', message: 'Content-Type 必须为 multipart/form-data' },
      requestId,
    )
    return
  }

  const todayDir = getTodayDir()
  const uploadDir = join(getBeecodeaiDir(), 'uploads', todayDir)
  await mkdir(uploadDir, { recursive: true })

  let fileSeen = false
  let tooLarge = false
  let tempPath: string | undefined
  let finalPath: string | undefined
  let relativePath: string | undefined
  let bytesWritten = 0
  let writeFinished: Promise<void> | undefined
  let output: ReturnType<typeof createWriteStream> | undefined

  const cleanup = async () => {
    if (tempPath) await rm(tempPath, { force: true }).catch(() => undefined)
  }

  await new Promise<void>((resolve) => {
    let settled = false
    const finish = async (status: number, body: Record<string, unknown>) => {
      if (settled) return
      settled = true
      if (status !== 200) await cleanup()
      writeNodeJson(res, status, body, requestId)
      resolve()
    }

    const fail = async (error: unknown) => {
      if (settled) return
      const message = error instanceof Error ? error.message : 'Upload failed'
      console.error(`[upload] failed rid=${requestId}: ${message}`)
      await finish(500, { code: 'InternalError', message: '附件上传失败，请重试' })
    }

    let parser: Busboy.Busboy
    try {
      parser = Busboy({
        headers: req.headers,
        limits: { files: 1, fileSize: maxBytes, fields: 1, fieldSize: 64 * 1024 },
      })
    } catch {
      void finish(400, { code: 'InvalidParams', message: '无效的 multipart 请求' })
      return
    }

    parser.on('file', (fieldname, file, info) => {
      if (fieldname !== 'file' || fileSeen) {
        file.resume()
        return
      }
      fileSeen = true
      const ext = getExtFromName(info.filename)
      const finalExt = ext !== 'bin' ? ext : getExtFromMime(info.mimeType)
      const filename = `${uuidv7()}.${finalExt}`
      relativePath = `${todayDir}/${filename}`
      finalPath = join(uploadDir, filename)
      tempPath = `${finalPath}.uploading`

      const fileOutput = createWriteStream(tempPath, { flags: 'wx' })
      output = fileOutput
      fileOutput.on('error', (error) => void fail(error))
      writeFinished = new Promise<void>((resolveWrite, rejectWrite) => {
        fileOutput.once('finish', resolveWrite)
        fileOutput.once('error', rejectWrite)
      })
      file.on('data', (chunk: Buffer) => {
        bytesWritten += chunk.length
      })
      file.on('limit', () => {
        tooLarge = true
      })
      file.on('error', (error) => void fail(error))
      file.pipe(fileOutput)
    })
    parser.on('filesLimit', () => {
      void finish(400, { code: 'InvalidParams', message: '只能上传一个文件' })
    })
    parser.on('fieldsLimit', () => {
      void finish(400, { code: 'InvalidParams', message: '上传表单字段过多' })
    })
    parser.on('error', (error) => void fail(error))
    parser.on('close', async () => {
      if (settled) return
      if (!fileSeen) {
        await finish(400, { code: 'InvalidParams', message: '缺少 file 参数' })
        return
      }
      if (tooLarge) {
        await finish(413, {
          code: 'PayloadTooLarge',
          message: maxSizeMessage(maxBytes),
          max_bytes: maxBytes,
        })
        return
      }
      if (!tempPath || !finalPath || !relativePath) {
        await finish(500, { code: 'InternalError', message: '附件上传状态异常' })
        return
      }
      try {
        await writeFinished
        await rename(tempPath, finalPath)
        tempPath = undefined
        console.log(`[upload] saved: ${relativePath} (${bytesWritten} bytes)`)
        await finish(200, { path: relativePath, size: bytesWritten, max_bytes: maxBytes })
      } catch (error) {
        await fail(error)
      }
    })
    req.on('aborted', () => {
      void (async () => {
        if (settled) return
        // Mark settled before destroy(): parser/write-stream errors caused by an
        // abort are expected and must not become a 500 response.
        settled = true
        const activeOutput = output
        const outputClosed =
          activeOutput && !activeOutput.closed
            ? new Promise<void>((resolveClose) => activeOutput.once('close', resolveClose))
            : undefined
        // An aborted stream rejects the normal success-path completion promise.
        // It is intentionally not awaited on this path, so consume that rejection.
        void writeFinished?.catch(() => undefined)
        req.unpipe(parser)
        parser.destroy()
        activeOutput?.destroy()
        await outputClosed
        await cleanup()
        writeNodeJson(
          res,
          499,
          { code: 'ClientClosedRequest', message: '客户端中断上传' },
          requestId,
        )
        resolve()
      })()
    })
    req.pipe(parser)
  })
}
