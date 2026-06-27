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
