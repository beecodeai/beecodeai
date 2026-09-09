import { open } from 'node:fs/promises'
import { charset as mimeCharset, lookup as mimeLookup } from 'mime-types'

const MIME_OVERRIDES: Record<string, string> = {
  ts: 'text/javascript',
  tsx: 'text/javascript',
  py: 'text/x-python',
}

const TEXT_APPLICATION_MIMES = new Set([
  'application/xml',
  'application/javascript',
  'application/typescript',
])

function addCharset(mime: string): string {
  const charset = mimeCharset(mime)
  if (charset) return `${mime}; charset=${charset.toLowerCase()}`
  if (mime.startsWith('text/') || TEXT_APPLICATION_MIMES.has(mime)) {
    return `${mime}; charset=utf-8`
  }
  return mime
}

function knownContentType(filename: string): string | undefined {
  const extension = filename.split('.').pop()?.toLowerCase() ?? ''
  const mime = MIME_OVERRIDES[extension] ?? mimeLookup(extension) ?? undefined
  return mime ? addCharset(mime) : undefined
}

export async function resolveFileContentType(filename: string, filePath: string): Promise<string> {
  const known = knownContentType(filename)
  if (known) return known

  const handle = await open(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let position = 0
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
      if (bytesRead === 0) return 'text/plain'
      if (buffer.subarray(0, bytesRead).includes(0)) return 'application/octet-stream'
      position += bytesRead
    }
  } finally {
    await handle.close()
  }
}
