export interface SerializedJson {
  text: string
  bytes: number
  hasBody: boolean
}

export function serializeJson(body: unknown): SerializedJson {
  const text = JSON.stringify(body)
  if (text === undefined) return { text: '', bytes: 0, hasBody: false }
  return { text, bytes: Buffer.byteLength(text, 'utf8'), hasBody: true }
}

export function jsonResponse(serialized: SerializedJson, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers as Bun.HeadersInit)
  if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  if (serialized.hasBody) headers.set('content-length', String(serialized.bytes))
  return new Response(serialized.hasBody ? serialized.text : null, { ...init, headers })
}
