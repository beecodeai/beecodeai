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
 *
 * POST /api/upload/image 保留作为向后兼容别名，行为与 /api/upload 一致。
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { Context as HonoContext } from 'hono'
import { v7 as uuidv7 } from 'uuid'
import { getBeecodeaiDir } from '../env-config'

/** 获取今天的日期目录名 (yyyymmdd) */
function getTodayDir(): string {
  const now = new Date()
  const y = now.getFullYear().toString()
  const m = (now.getMonth() + 1).toString().padStart(2, '0')
  const d = now.getDate().toString().padStart(2, '0')
  return `${y}${m}${d}`
}

/** 从 MIME 类型获取文件扩展名 */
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
    // 文档
    'application/json': 'json',
    'application/pdf': 'pdf',
    'application/xml': 'xml',
    'application/zip': 'zip',
    'application/gzip': 'gz',
    'application/x-tar': 'tar',
    // 代码
    'application/x-python-code': 'py',
    'application/typescript': 'ts',
  }
  return map[mimeType] ?? 'bin'
}

/**
 * 从原始文件名推断扩展名（当 MIME 无法识别时回退）。
 * 后端自行从文件名提取，不依赖前端传 name。
 */
function getExtFromName(name: string): string {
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

    // 生成文件路径：优先从 MIME 类型推导扩展名，回退到文件名
    const todayDir = getTodayDir()
    const ext =
      file.type && file.type !== 'application/octet-stream'
        ? getExtFromMime(file.type)
        : getExtFromName(file.name)
    const filename = `${uuidv7()}.${ext}`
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

/** @deprecated 向后兼容别名，等同于 handleUpload */
export const handleUploadImage = handleUpload
