import { createHash } from 'node:crypto'
import { createWriteStream, mkdirSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import Busboy from 'busboy'
import { createUploadTempId } from './attachment-id.js'
import {
  ATTACHMENT_UPLOAD_MAX_BYTES,
  attachmentUploadTooLargeMessage,
} from './attachment-limits.js'
import { AttachmentUploadMetadataSchema, commitAttachment } from './attachment-routes.js'
import { parse } from './business-shared.js'
import type { ServerDependencies } from './dependencies.js'
import { errorCodeToHttpStatus, RpcError } from './errors.js'
import { type SerializedJson, serializeJson } from './json-response.js'
import { logCatch } from './log-catch.js'
import type { RepoReadActor } from './repo-visibility.js'
import { logHttpIn, logHttpOut } from './request-logger.js'

const MAX_MULTIPART_OVERHEAD_BYTES = 64 * 1024

function writeJson(
  res: ServerResponse,
  status: number,
  serialized: SerializedJson,
  requestId: string,
): void {
  if (res.destroyed || res.headersSent || res.writableEnded) return
  res.writeHead(status, {
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'X-Request-Id',
    'content-type': 'application/json',
    'content-length': String(serialized.bytes),
    'x-request-id': requestId,
  })
  res.end(serialized.text)
}

export async function handleAttachmentStreamUpload(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDependencies,
  requestId: string,
  actor: RepoReadActor,
  isAgentUpload: boolean,
): Promise<number> {
  const start = Date.now()
  const method = req.method ?? 'POST'
  const path = '/api/attachment/upload'
  const maxBytes = ATTACHMENT_UPLOAD_MAX_BYTES
  const declaredLength = Number(req.headers['content-length'])
  const reqBytes = Number.isSafeInteger(declaredLength) && declaredLength >= 0 ? declaredLength : 0
  logHttpIn(requestId, method, path, reqBytes)
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes + MAX_MULTIPART_OVERHEAD_BYTES) {
    req.resume()
    const body = {
      code: 'PayloadTooLarge',
      message: attachmentUploadTooLargeMessage(),
      maxBytes,
    }
    const serialized = serializeJson(body)
    logHttpOut(requestId, method, path, 413, Date.now() - start, serialized.bytes, serialized.text)
    writeJson(res, 413, serialized, requestId)
    return 413
  }

  mkdirSync(deps.attachmentDir, { recursive: true })
  const tempPath = join(deps.attachmentDir, `${createUploadTempId()}.uploading`)
  let taskId: number | undefined
  let fileFilename = ''
  let fileSeen = false
  let invalid = false
  let tooLarge = false
  let sizeBytes = 0
  // 与 sizeBytes 同一批字节累计内容摘要：落库时用于同任务内复用已有附件，不再额外读一遍文件。
  const contentHash = createHash('sha256')
  let output: ReturnType<typeof createWriteStream> | undefined
  let writeFinished: Promise<void> | undefined

  return new Promise<number>((resolve) => {
    let settled = false
    const cleanup = () => rmSync(tempPath, { force: true })
    const finish = (status: number, body: Record<string, unknown>) => {
      if (settled) return
      settled = true
      cleanup()
      const serialized = serializeJson(body)
      logHttpOut(
        requestId,
        method,
        path,
        status,
        Date.now() - start,
        serialized.bytes,
        status >= 400 ? serialized.text : undefined,
      )
      writeJson(res, status, serialized, requestId)
      resolve(status)
    }
    const fail = (error: unknown) => {
      void writeFinished?.catch(() => undefined)
      const rpcError =
        error instanceof RpcError
          ? error
          : new RpcError('InternalError', '服务器内部错误，请稍后重试')
      const internal = rpcError.code === 'InternalError'
      finish(errorCodeToHttpStatus(rpcError.code), {
        code: rpcError.code,
        message: internal ? '服务器内部错误，请稍后重试' : rpcError.message,
        ...(!internal && rpcError.data !== undefined ? { data: rpcError.data } : {}),
      })
    }

    let parser: ReturnType<typeof Busboy>
    try {
      parser = Busboy({
        headers: req.headers,
        defParamCharset: 'utf8',
        limits: {
          files: 1,
          fileSize: maxBytes + 1,
          fields: 1,
          fieldSize: 64 * 1024,
        },
      })
    } catch {
      finish(400, {
        code: 'InvalidParams',
        message: '上传请求格式无效',
      })
      return
    }

    parser.on('field', (name, value) => {
      if (name === 'taskId') {
        const parsed = Number(value)
        if (!Number.isSafeInteger(parsed) || parsed <= 0) invalid = true
        else taskId = parsed
      } else invalid = true
    })
    parser.on('file', (name, file, info) => {
      if (name !== 'file' || fileSeen) {
        invalid = true
        file.resume()
        return
      }
      fileSeen = true
      fileFilename = info.filename
      output = createWriteStream(tempPath, { flags: 'wx' })
      // 写临时文件失败的唯一记录点：fail() 把同一次失败转成 500，但对外文案是通用的。
      output.once('error', (error: unknown) => logCatch('attachment.upload.writeFinished', error))
      writeFinished = new Promise<void>((resolveWrite, rejectWrite) => {
        output?.once('finish', resolveWrite)
        output?.once('error', rejectWrite)
      })
      output.on('error', fail)
      file.on('data', (chunk: Buffer) => {
        sizeBytes += chunk.length
        contentHash.update(chunk)
      })
      file.on('limit', () => {
        tooLarge = true
      })
      file.on('error', fail)
      file.pipe(output)
    })
    parser.on('filesLimit', () => {
      invalid = true
    })
    parser.on('fieldsLimit', () => {
      invalid = true
    })
    parser.on('error', fail)
    parser.on('close', async () => {
      if (settled) return
      if (!fileSeen) {
        finish(400, { code: 'InvalidParams', message: '上传表单无效' })
        return
      }
      try {
        await writeFinished
        if (invalid) {
          finish(400, {
            code: 'InvalidParams',
            message: '上传表单无效',
          })
          return
        }
        if (tooLarge) {
          finish(413, {
            code: 'PayloadTooLarge',
            message: attachmentUploadTooLargeMessage(),
            maxBytes,
          })
          return
        }
        const metadata = parse(AttachmentUploadMetadataSchema, {
          taskId,
          filename: fileFilename,
        })
        const attachment = await commitAttachment(deps, {
          ...metadata,
          tempPath,
          sizeBytes,
          contentHash: contentHash.digest(),
          actor,
          isAgentUpload,
          requestId,
        })
        settled = true
        const serialized = serializeJson(attachment)
        logHttpOut(requestId, method, path, 200, Date.now() - start, serialized.bytes)
        writeJson(res, 200, serialized, requestId)
        resolve(200)
      } catch (error) {
        fail(error)
      }
    })
    req.on('aborted', () => {
      if (settled) return
      settled = true
      void writeFinished?.catch(() => undefined)
      req.unpipe(parser)
      parser.destroy()
      output?.destroy()
      cleanup()
      const body = { code: 'InvalidRequest', message: '客户端已断开连接' }
      const serialized = serializeJson(body)
      logHttpOut(
        requestId,
        method,
        path,
        499,
        Date.now() - start,
        serialized.bytes,
        serialized.text,
      )
      writeJson(res, 499, serialized, requestId)
      resolve(499)
    })
    req.pipe(parser)
  })
}
