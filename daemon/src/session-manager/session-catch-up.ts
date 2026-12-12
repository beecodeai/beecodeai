/**
 * 事件抓取的「游标超前」校正：服务端数据回退（恢复旧备份）后，本机游标可能大于任务水位。
 * 不校正的话 `id > 游标` 会把之后新生成的事件全部过滤掉，会话静默停住。
 *
 * 只在游标确实超前时下调（只降不升），并立刻从水位处重取一次；水位缺失时不下调（不知道就不动）。
 */

/** 只依赖用到的两个字段：本批事件与服务端任务水位。 */
export interface WatermarkedPage {
  items: unknown[]
  watermark?: number
}

export async function fetchPageLoweringWatermark<P extends WatermarkedPage>(params: {
  sessionId: number
  afterEventId: number
  limit: number
  fetchPage(sessionId: number, afterEventId: number, limit: number): Promise<P>
  lower(sessionId: number, watermark: number): void
  log?(line: string): void
}): Promise<P> {
  const page = await params.fetchPage(params.sessionId, params.afterEventId, params.limit)
  const watermark = page.watermark
  if (watermark === undefined || params.afterEventId <= watermark) return page
  params.lower(params.sessionId, watermark)
  params.log?.(
    `[event-catch-up] session ${params.sessionId} cursor ${params.afterEventId} is ahead of watermark ${watermark}; lowered`,
  )
  return params.fetchPage(params.sessionId, watermark, params.limit)
}
