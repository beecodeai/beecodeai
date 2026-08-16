import { createWriteStream, mkdirSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import Busboy from 'busboy'
import { createAttachmentId } from './attachment-id.js'
import { AttachmentUploadMetadataSchema, commitAttachment } from './attachment-routes.js'
import { parse } from './business-shared.js'
import type { ServerDependencies } from './dependencies.js'
import { errorCodeToHttpStatus, RpcError } from './errors.js'
import { logHttp } from './request-logger.js'
import { mapSqliteError } from './sqlite-errors.js'

const DEFAULT_UPLOAD_MAX_BYTES = 200 * 1024 * 1024
const MAX_MULTIPART_OVERHEAD_BYTES = 64 * 1024

export function getUploadMaxBytes(): number {
  const raw = process.env.BEECODEAI_UPLOAD_MAX_BYTES
  if (raw === undefined) return DEFAULT_UPLOAD_MAX_BYTES
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_UPLOAD_MAX_BYTES
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  requestId: string,
): void {
  if (res.destroyed || res.headersSent || res.writableEnded) return
  res.writeHead(status, {
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'X-Request-Id',
    'content-type': 'application/json',
    'x-request-id': requestId,
  })
  res.end(JSON.stringify(body))
}

export async function handleAttachmentStreamUpload(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDependencies,
  requestId: string,
): Promise<number> {
  const maxBytes = getUploadMaxBytes()
  const declaredLength = Number(req.headers['content-length'])
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes + MAX_MULTIPART_OVERHEAD_BYTES) {
    req.resume()
    const body = { code: 'PayloadTooLarge', message: 'Request body too large' }
    logHttp(requestId, 'out', '/api/attachment/upload', body, 413)
    writeJson(res, 413, body, requestId)
    return 413
  }

  mkdirSync(deps.attachmentDir, { recursive: true })
  const tempPath = join(deps.attachmentDir, `${createAttachmentId()}.uploading`)
  let taskId: number | undefined
  let fileFilename = ''
  let fileMediaType = 'application/octet-stream'
  let fileSeen = false
  let invalid = false
  let tooLarge = false
  let sizeBytes = 0
  let output: ReturnType<typeof createWriteStream> | undefined
  let writeFinished: Promise<void> | undefined

  return new Promise<number>((resolve) => {
    let settled = false
    const cleanup = () => rmSync(tempPath, { force: true })
    const finish = (status: number, body: Record<string, unknown>) => {
      if (settled) return
      settled = true
      cleanup()
      logHttp(requestId, 'out', '/api/attachment/upload', body, status)
      writeJson(res, status, body, requestId)
      resolve(status)
    }
    const fail = (error: unknown) => {
      void writeFinished?.catch(() => undefined)
      const mapped = mapSqliteError(error)
      const rpcError =
        mapped instanceof RpcError ? mapped : new RpcError('InternalError', 'Internal error')
      finish(errorCodeToHttpStatus(rpcError.code), {
        code: rpcError.code,
        message: rpcError.message,
        ...(rpcError.data === undefined ? {} : { data: rpcError.data }),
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
        message: 'Invalid multipart request',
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
      fileMediaType = info.mimeType || 'application/octet-stream'
      output = createWriteStream(tempPath, { flags: 'wx' })
      writeFinished = new Promise<void>((resolveWrite, rejectWrite) => {
        output?.once('finish', resolveWrite)
        output?.once('error', rejectWrite)
      })
      output.on('error', fail)
      file.on('data', (chunk: Buffer) => {
        sizeBytes += chunk.length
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
        finish(400, { code: 'InvalidParams', message: 'Invalid upload form' })
        return
      }
      try {
        await writeFinished
        if (invalid) {
          finish(400, {
            code: 'InvalidParams',
            message: 'Invalid upload form',
          })
          return
        }
        if (tooLarge) {
          finish(413, {
            code: 'PayloadTooLarge',
            message: 'Request body too large',
          })
          return
        }
        const metadata = parse(AttachmentUploadMetadataSchema, {
          taskId,
          filename: fileFilename,
          mediaType: fileMediaType,
        })
        const attachment = commitAttachment(deps, {
          ...metadata,
          tempPath,
          sizeBytes,
        })
        settled = true
        logHttp(requestId, 'out', '/api/attachment/upload', attachment, 200)
        writeJson(res, 200, attachment, requestId)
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
      const body = { code: 'InvalidRequest', message: 'Client closed request' }
      logHttp(requestId, 'out', '/api/attachment/upload', body, 499)
      writeJson(res, 499, body, requestId)
      resolve(499)
    })
    req.pipe(parser)
  })
}
