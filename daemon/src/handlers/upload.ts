/**
 * Upload handler — 图片/附件上传
 *
 * POST /api/upload/image
 * Content-Type: multipart/form-data
 * Body: { file: File }
 *
 * 响应: { path: string }
 * path 格式: {yyyymmdd}/{uuidv7}.{ext}
 *
 * 存储路径: ~/.beecodeai/uploads/{yyyymmdd}/{uuidv7}.{ext}
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
  }
  return map[mimeType] ?? 'bin'
}

export async function handleUploadImage(c: HonoContext): Promise<Response> {
  try {
    const body = await c.req.parseBody()
    const file = body.file

    if (!file || !(file instanceof File)) {
      return Response.json({ code: 'InvalidParams', message: '缺少 file 参数' }, { status: 400 })
    }

    // 验证文件类型
    if (!file.type.startsWith('image/')) {
      return Response.json({ code: 'InvalidFileType', message: '只支持图片文件' }, { status: 400 })
    }

    // 生成文件路径
    const todayDir = getTodayDir()
    const ext = getExtFromMime(file.type)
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
