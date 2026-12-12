import { describe, expect, it, vi } from 'vitest'
import { fetchPageLoweringWatermark } from '../../src/session-manager/session-catch-up'

describe('fetchPageLoweringWatermark', () => {
  it('lowers an ahead cursor once and refetches from the watermark', async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ items: [], readThroughEventId: 20, hasMore: false, watermark: 20 })
      .mockResolvedValueOnce({
        items: [{ id: 21 }],
        readThroughEventId: 21,
        hasMore: false,
        watermark: 20,
      })
    const lower = vi.fn()
    const page = await fetchPageLoweringWatermark({
      sessionId: 1,
      afterEventId: 39,
      limit: 100,
      fetchPage,
      lower,
      log: () => undefined,
    })
    expect(lower).toHaveBeenCalledWith(1, 20)
    expect(fetchPage).toHaveBeenLastCalledWith(1, 20, 100)
    expect(page.items).toEqual([{ id: 21 }])
  })

  it('does not lower when the cursor is within the watermark', async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValue({ items: [], readThroughEventId: 5, hasMore: false, watermark: 20 })
    const lower = vi.fn()
    await fetchPageLoweringWatermark({
      sessionId: 1,
      afterEventId: 5,
      limit: 100,
      fetchPage,
      lower,
    })
    expect(lower).not.toHaveBeenCalled()
    expect(fetchPage).toHaveBeenCalledOnce()
  })

  it('does not lower when the Server omits the watermark', async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValue({ items: [], readThroughEventId: 0, hasMore: false })
    const lower = vi.fn()
    await fetchPageLoweringWatermark({
      sessionId: 1,
      afterEventId: 39,
      limit: 100,
      fetchPage,
      lower,
    })
    expect(lower).not.toHaveBeenCalled()
  })
})
