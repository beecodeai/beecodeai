export const MAX_BODY_BYTES = 10 * 1024 * 1024

/** JSON 解析失败等客户端错误。 */
export class BadRequestError extends Error {
  readonly bodyBytes: number

  constructor(message: string, bodyBytes: number) {
    super(message)
    this.name = 'BadRequestError'
    this.bodyBytes = bodyBytes
  }
}

/** 解析 Hono Request 的 JSON body，空体返回 {}。 */
export async function parseHonoJsonBody(
  req: Request,
): Promise<{ body: unknown; bodyBytes: number }> {
  const text = await req.text()
  const bodyBytes = Buffer.byteLength(text, 'utf8')
  if (!text?.trim()) return { body: {}, bodyBytes }
  try {
    return { body: JSON.parse(text), bodyBytes }
  } catch {
    throw new BadRequestError('JSON 解析失败', bodyBytes)
  }
}
