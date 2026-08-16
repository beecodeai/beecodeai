export const MAX_BODY_BYTES = 10 * 1024 * 1024

/** JSON 解析失败等客户端错误。 */
export class BadRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BadRequestError'
  }
}

/** 解析 Hono Request 的 JSON body，空体返回 {}。 */
export async function parseHonoJsonBody(req: Request): Promise<unknown> {
  const text = await req.text()
  if (!text?.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new BadRequestError('JSON 解析失败')
  }
}
