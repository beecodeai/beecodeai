import { describe, expect, it } from 'vitest'
import {
  clampImageOffset,
  clampImageScale,
  IMAGE_PINCH_ZOOM_COEF,
  IMAGE_SCALE_FLOOR,
  IMAGE_WHEEL_ZOOM_COEF,
  imageMaxScale,
  imageZoomPercent,
  isWheelNotch,
  nextDoubleClickScale,
  wheelZoomCoef,
  wheelZoomFactor,
  zoomTransformAtPoint,
} from '@/utils/image-zoom'

describe('imageMaxScale', () => {
  it('整页大图按原图 1:1 算上限', () => {
    // 1440×7480 的落地页截图在手机预览区里只有约 108 宽，1:1 需要约 13.3 倍。
    expect(imageMaxScale(1440, 108)).toBeCloseTo(13.33, 2)
    expect(imageMaxScale(2880, 108)).toBeCloseTo(26.67, 2)
  })

  it('小图保留 4 倍下限', () => {
    // 1080 宽的手机截图在 360 宽里 1:1 只需 3 倍，仍然允许放到 4 倍。
    expect(imageMaxScale(1080, 360)).toBe(IMAGE_SCALE_FLOOR)
    expect(imageMaxScale(500, 300)).toBe(IMAGE_SCALE_FLOOR)
  })

  it('尺寸还没量出来时退回 4 倍', () => {
    expect(imageMaxScale(0, 108)).toBe(IMAGE_SCALE_FLOOR)
    expect(imageMaxScale(1440, 0)).toBe(IMAGE_SCALE_FLOOR)
    expect(imageMaxScale(Number.NaN, 108)).toBe(IMAGE_SCALE_FLOOR)
  })
})

describe('clampImageScale', () => {
  it('桌面缩放始终落在适应窗口和上限之间', () => {
    expect(clampImageScale(0.5, 12.86)).toBe(1)
    expect(clampImageScale(1.2, 12.86)).toBe(1.2)
    expect(clampImageScale(99, 12.86)).toBeCloseTo(12.86, 2)
    expect(clampImageScale(Number.NaN, 4)).toBe(1)
  })
})

describe('clampImageOffset', () => {
  it('适应窗口时图片边缘可以到中线', () => {
    // 322 宽的图适应窗口，最多平移 161，边缘正好到中线；再多就夹住。
    expect(clampImageOffset(161, 322)).toBe(161)
    expect(clampImageOffset(-161, 322)).toBe(-161)
    expect(clampImageOffset(1000, 322)).toBe(161)
    expect(clampImageOffset(-1000, 322)).toBe(-161)
  })

  it('传进来的显示长度已经乘过缩放', () => {
    // 同一张 322 宽的图放大 2 倍，显示长度是 644，边缘到中线需要 322。
    expect(clampImageOffset(1000, 644)).toBe(322)
    expect(clampImageOffset(-1000, 644)).toBe(-322)
  })

  it('小图只允许移自身尺寸的一半，不会被推飞', () => {
    expect(clampImageOffset(100, 100)).toBe(50)
    expect(clampImageOffset(-100, 100)).toBe(-50)
  })

  it('尺寸还没量出来时不产生平移动量', () => {
    expect(clampImageOffset(100, 0)).toBe(0)
  })
})

describe('imageZoomPercent', () => {
  it('比例相对原图：整页图适应窗口约 8%，放到 1:1 是 100%', () => {
    expect(imageZoomPercent(1, 1440 / 112)).toBe(8)
    expect(imageZoomPercent(1440 / 112, 1440 / 112)).toBe(100)
  })

  it('小图适应窗口就是 100%，4 倍下限到 400%', () => {
    expect(imageZoomPercent(1, 1)).toBe(100)
    expect(imageZoomPercent(2, 1)).toBe(200)
    expect(imageZoomPercent(4, 1)).toBe(400)
  })

  it('还没量出尺寸时按 100% 显示，不出现负数或 NaN', () => {
    expect(imageZoomPercent(1, 0)).toBe(100)
    expect(imageZoomPercent(1, Number.NaN)).toBe(100)
  })
})

describe('zoomTransformAtPoint', () => {
  it('缩放前后光标下的内容点不动', () => {
    const next = zoomTransformAtPoint({ scale: 1, x: 0, y: 0 }, { x: 100, y: 50 }, 2)
    expect(next.scale).toBe(2)
    // 内容点 (100, 50) 在缩放前后都映射到同一个屏幕点。
    expect(next.x + (100 / 1) * 2).toBe(100)
    expect(next.y + (50 / 1) * 2).toBe(50)
  })

  it('已有平移时同样保持光标锚点', () => {
    const next = zoomTransformAtPoint({ scale: 2, x: 40, y: -20 }, { x: 100, y: 50 }, 4)
    // 当前光标下的内容点：((100-40)/2, (50+20)/2) = (30, 35)
    expect(next.x + 30 * 4).toBe(100)
    expect(next.y + 35 * 4).toBe(50)
  })
})

describe('isWheelNotch', () => {
  it('整格滚轮（Windows 100/120、Linux 53）判成鼠标', () => {
    expect(isWheelNotch(100)).toBe(true)
    expect(isWheelNotch(120)).toBe(true)
    expect(isWheelNotch(-53)).toBe(true)
  })

  it('像素级小步长（macOS 触控板 / 精密鼠标 4px）判成触控板', () => {
    expect(isWheelNotch(4)).toBe(false)
    expect(isWheelNotch(12.5)).toBe(false)
    expect(isWheelNotch(-49)).toBe(false)
    expect(isWheelNotch(0)).toBe(false)
  })

  it('行 / 页模式的整格跳也判成鼠标', () => {
    expect(isWheelNotch(3, 1)).toBe(true)
    expect(isWheelNotch(1, 2)).toBe(true)
  })
})

describe('wheelZoomCoef', () => {
  it('鼠标整格用滚轮系数，像素级用捏合系数', () => {
    expect(wheelZoomCoef(100)).toBe(IMAGE_WHEEL_ZOOM_COEF)
    expect(wheelZoomCoef(4)).toBe(IMAGE_PINCH_ZOOM_COEF)
    expect(wheelZoomCoef(3, 1)).toBe(IMAGE_WHEEL_ZOOM_COEF)
  })
})

describe('wheelZoomFactor', () => {
  it('鼠标一格 deltaY=100 约 ×1.2', () => {
    expect(wheelZoomFactor(-100, 0)).toBeCloseTo(1.1972, 3)
    expect(wheelZoomFactor(100, 0)).toBeCloseTo(1 / 1.1972, 3)
  })

  it('触控板小步滚动按累计量放大', () => {
    expect(wheelZoomFactor(-10, 0)).toBeCloseTo(1.0181, 3)
    expect(wheelZoomFactor(0, 0)).toBe(1)
    expect(wheelZoomFactor(Number.NaN, 0)).toBe(1)
  })

  it('捏合系数比滚轮大 10 倍：20 个 deltaY=-3 的事件能到 2.95 倍', () => {
    // 现状（滚轮系数）只放大 11%，同一段手势几乎没动——这就是「捏合太慢」的根因。
    expect(Math.exp(3 * 20 * IMAGE_WHEEL_ZOOM_COEF)).toBeCloseTo(1.114, 3)
    const pinch = wheelZoomFactor(-3, 0, IMAGE_PINCH_ZOOM_COEF)
    expect(pinch).toBeCloseTo(1.0555, 3)
    expect(pinch ** 20).toBeCloseTo(2.945, 2)
  })

  it('行 / 页模式换算成像素，单次夹到 ±120', () => {
    expect(wheelZoomFactor(-3, 1)).toBeCloseTo(1.1951, 3)
    expect(wheelZoomFactor(-0.125, 2)).toBeCloseTo(1.1972, 3)
    expect(wheelZoomFactor(-1000, 0)).toBeCloseTo(1.2412, 3)
    expect(wheelZoomFactor(1000, 0)).toBeCloseTo(1 / 1.2412, 3)
  })
})

describe('nextDoubleClickScale', () => {
  it('大图在适应窗口和原图 1:1 之间切换', () => {
    expect(nextDoubleClickScale(1, 12.86, 12.86)).toBeCloseTo(12.86, 2)
    expect(nextDoubleClickScale(12.86, 12.86, 12.86)).toBe(1)
  })

  it('小图适应窗口就是 100% 时退到 2 倍，再双击回适应窗口', () => {
    expect(nextDoubleClickScale(1, 1, 4)).toBe(2)
    expect(nextDoubleClickScale(2, 1, 4)).toBe(1)
  })

  it('上限不足 2 倍时不超过上限', () => {
    expect(nextDoubleClickScale(1, 1, 1.5)).toBe(1.5)
  })
})
