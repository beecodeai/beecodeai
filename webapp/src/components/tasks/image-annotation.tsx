import { X } from 'lucide-react'
import { getStroke } from 'perfect-freehand'
import {
  forwardRef,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react'
import { ZoomControls } from '@/components/attachment-preview/zoom-controls'
import { useDesktopZoomControls } from '@/hooks/use-media-query'
import { cn } from '@/lib/utils'
import { pushOverlayBackHandler } from '@/navigation/overlay-back'
import {
  clampImageOffset,
  clampImageScale,
  IMAGE_ZOOM_BUTTON_STEP,
  imageMaxScale,
  nextDoubleClickScale,
  type WebKitGestureEvent,
  wheelZoomCoef,
  wheelZoomFactor,
  zoomTransformAtPoint,
} from '@/utils/image-zoom'
import { isMacos, isTouchPrimary } from '@/utils/platform'
import { safeEncode } from './canvas-to-jpeg'
import { IMAGE_COMPRESS_JPEG_QUALITY, IMAGE_COMPRESS_MAX_EDGE } from './image-compress'

export interface ImageAnnotationHandle {
  /** 撤销最后一笔；返回剩余笔画数 */
  undo: () => number
  /** 合成图片 + 笔画，交给调用方上传 */
  toBlob: () => Promise<Blob | null>
}

interface Props {
  src: string
  title: string
  onClose: () => void
  onStrokeCountChange: (count: number) => void
}

interface Stroke {
  /** 归一化坐标（0..1，相对图片） */
  points: Array<{ x: number; y: number }>
  /**
   * 这一笔在画布像素下的线宽，落笔时按当时的缩放算好存下来。
   * 存成「画布像素」而不是屏幕像素，是因为绘制和导出都用画布坐标：
   * 屏幕上画布被 CSS 放大 transform.scale 倍，若线宽固定，放大后笔画就跟着变粗。
   * 这里除以落笔时的 scale，屏幕上看起来粗细一致；导出时按画布坐标还原，与所见一致。
   */
  width: number
}

const STROKE_WIDTH = 4
const STROKE_COLOR = '#ff3b30'
/**
 * 画布长边上限：和图片上传 / 截图压缩共用一处常量（4096），超出的等比缩到上限——
 * 笔画是归一化坐标，不受影响。
 */
const MAX_CANVAS_EDGE = IMAGE_COMPRESS_MAX_EDGE

/** perfect-freehand 返回轮廓点，转成可填充的 path。 */
function outlineToPath(outline: number[][]): string {
  if (outline.length === 0) return ''
  const parts: Array<string | number> = ['M', outline[0][0], outline[0][1], 'Q']
  for (let i = 0; i < outline.length; i += 1) {
    const [x0, y0] = outline[i]
    const [x1, y1] = outline[(i + 1) % outline.length]
    parts.push(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2)
  }
  parts.push('Z')
  return parts.join(' ')
}

/**
 * 标注页：只有一个态。
 * 手势是单源的：单指落在画布上只画线；双指在一次 touchmove 里同时算出缩放与平移
 * （S = S0*D/D0、T = M - center - ((M0-center-T0)/S0)*S，含 0.2% 死区），不再引入手势库。
 * 笔迹用 perfect-freehand；笔画存归一化坐标，画布按（上限内的）原图分辨率，放大不糊、导出与显示同一套坐标。
 */
export const ImageAnnotation = forwardRef<ImageAnnotationHandle, Props>(function ImageAnnotation(
  { src, title, onClose, onStrokeCountChange },
  ref,
) {
  const imageRef = useRef<HTMLImageElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const boxRef = useRef<HTMLDivElement | null>(null)
  const strokesRef = useRef<Stroke[]>([])
  const drawingRef = useRef<Stroke | null>(null)
  const pendingRef = useRef<{ x: number; y: number; at: number } | null>(null)
  // 多指按下时进入缩放手势：放弃待定笔画，并暂停绘制
  const activePointersRef = useRef(new Set<number>())
  const transformRef = useRef({ scale: 1, x: 0, y: 0 })
  const [transform, setTransform] = useState({ scale: 1, x: 0, y: 0 })
  const [size, setSize] = useState({ width: 0, height: 0 })
  // 桌面端（鼠标 / 触控板）才显示缩放控件、支持滚轮缩放和空格拖动平移。
  // 与图片预览同一条判据：窄屏 / 触摸设备只留手势缩放，不出现 −/+ 与快捷键。
  const desktopControls = useDesktopZoomControls()
  const [spaceHeld, setSpaceHeld] = useState(false)
  const spaceRef = useRef(false)
  const panRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    baseX: number
    baseY: number
  } | null>(null)
  // 最大缩放按原图分辨率算（utils/image-zoom.ts）；原图 1:1 对应 nativeScale。
  const naturalWidth = imageRef.current?.naturalWidth ?? 0
  const maxScale = imageMaxScale(naturalWidth, size.width)
  const nativeScale = size.width > 0 && naturalWidth > 0 ? naturalWidth / size.width : 1
  const maxScaleRef = useRef(maxScale)
  const nativeScaleRef = useRef(nativeScale)
  const rootRef = useRef<HTMLDivElement | null>(null)
  // 返回 / Esc 的关闭路径和右上角 X 一致；用 ref 读最新回调，避免重注册覆盖层。
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const frameRef = useRef(0)
  const applyTransform = useCallback((next: { scale: number; x: number; y: number }) => {
    // 平移边界：标注页是画布，图片边缘可以拖到视口中线，手才能停在中间画贴边的按钮。
    // 中线始终留在图内，图不会被整个拖丢；不能放开成无边界——没有边界时，
    // 手指一甩就把画面推出可视区，下一个手势从越界位置继续，看起来就是「跳位」。
    const contentW = imageRef.current?.clientWidth ?? 0
    const contentH = imageRef.current?.clientHeight ?? 0
    transformRef.current = {
      scale: next.scale,
      x: clampImageOffset(next.x, contentW * next.scale),
      y: clampImageOffset(next.y, contentH * next.scale),
    }
    // 合帧：同一帧里 pinch 和双指位移可能各来一次，逐次 setState 会抖
    if (frameRef.current) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0
      setTransform(transformRef.current)
    })
  }, [])

  useEffect(() => {
    return () => {
      if (frameRef.current) cancelAnimationFrame(frameRef.current)
    }
  }, [])

  // Android 返回键先退标注、再退预览；不注册的话会直接关掉整个预览并丢掉笔画。
  useEffect(() => pushOverlayBackHandler(() => onCloseRef.current()), [])

  useEffect(() => {
    maxScaleRef.current = maxScale
    nativeScaleRef.current = nativeScale
  }, [maxScale, nativeScale])

  // 桌面端打开标注时把焦点收到标注层：否则从草稿内联图进来时编辑器还有焦点，
  // 空格 / +− 会落进草稿。移动端刻意不移焦（保留键盘），手势本来也不用键盘。
  useEffect(() => {
    if (isTouchPrimary()) return
    rootRef.current?.focus({ preventScroll: true })
  }, [])

  /** 指针位置换成「相对盒子中心」的坐标（标注变换以中心为原点）。 */
  const pointFromClient = useCallback((clientX: number, clientY: number) => {
    const box = boxRef.current
    if (!box) return { x: 0, y: 0 }
    const rect = box.getBoundingClientRect()
    return {
      x: clientX - (rect.left + rect.width / 2),
      y: clientY - (rect.top + rect.height / 2),
    }
  }, [])

  /** 以 point（相对盒子中心）为中心缩放到 targetScale，边界交给 applyTransform。 */
  const zoomAtPoint = useCallback(
    (targetScale: number, point: { x: number; y: number }) => {
      const current = transformRef.current
      const target = clampImageScale(targetScale, maxScaleRef.current)
      if (Math.abs(target - current.scale) < 0.0001) return
      applyTransform(zoomTransformAtPoint(current, point, target))
    },
    [applyTransform],
  )

  /**
   * 适应窗口：比例回到 1，并把平移归零。
   *
   * 不能只走 zoomAtPoint(1, 中心)：比例已经是 1 时它会提前返回，改完边界后
   * 1 倍也能平移，桌面点「适应窗口」/按 0 就回不了中。
   */
  const fitToWindow = useCallback(() => {
    applyTransform({ scale: 1, x: 0, y: 0 })
  }, [applyTransform])

  // 桌面滚轮 / 触控板：macOS 两指滚动 = 平移（预览 / Figma 惯例），其他平台滚轮 = 缩放；
  // 捏合（ctrl+wheel）与 ⌘ / Ctrl + 滚轮 = 缩放。挂在画布区，标题栏上滚不生效。
  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = box.getBoundingClientRect()
      const point = {
        x: event.clientX - (rect.left + rect.width / 2),
        y: event.clientY - (rect.top + rect.height / 2),
      }
      // 捏合 / ⌘+滚轮是像素级小步长，用捏合系数；鼠标滚轮整格用滚轮系数。
      if (event.ctrlKey || event.metaKey) {
        const factor = wheelZoomFactor(
          event.deltaY,
          event.deltaMode,
          wheelZoomCoef(event.deltaY, event.deltaMode),
        )
        if (factor === 1) return
        zoomAtPoint(transformRef.current.scale * factor, point)
        return
      }
      if (isMacos()) {
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1
        const current = transformRef.current
        applyTransform({
          scale: current.scale,
          x: current.x - event.deltaX * unit,
          y: current.y - event.deltaY * unit,
        })
        return
      }
      const factor = wheelZoomFactor(event.deltaY, event.deltaMode)
      if (factor === 1) return
      zoomAtPoint(transformRef.current.scale * factor, point)
    }
    box.addEventListener('wheel', onWheel, { passive: false })
    return () => box.removeEventListener('wheel', onWheel)
  }, [applyTransform, zoomAtPoint])

  // WebKit 专有捏合事件（Safari / macOS 桌面客户端）：按手指距离 1:1 缩放，
  // 并阻止页面自身缩放——不处理的话 Safari 会把整个页面放大，图片本身不动。
  useEffect(() => {
    // 只在桌面（鼠标 / 触控板）接：iOS 的触摸捏合也会发 gesture 事件，
    // 接上会和页面自己的双指捏合重复放大。
    if (!desktopControls) return
    const box = boxRef.current
    if (!box) return
    let baseScale: number | null = null
    const onGestureStart = (event: WebKitGestureEvent) => {
      event.preventDefault()
      baseScale = transformRef.current.scale
    }
    const onGestureChange = (event: WebKitGestureEvent) => {
      event.preventDefault()
      const rect = box.getBoundingClientRect()
      zoomAtPoint((baseScale ?? transformRef.current.scale) * (event.scale || 1), {
        x: event.clientX - (rect.left + rect.width / 2),
        y: event.clientY - (rect.top + rect.height / 2),
      })
    }
    const onGestureEnd = (event: WebKitGestureEvent) => {
      event.preventDefault()
      baseScale = null
    }
    box.addEventListener('gesturestart', onGestureStart)
    box.addEventListener('gesturechange', onGestureChange)
    box.addEventListener('gestureend', onGestureEnd)
    return () => {
      box.removeEventListener('gesturestart', onGestureStart)
      box.removeEventListener('gesturechange', onGestureChange)
      box.removeEventListener('gestureend', onGestureEnd)
    }
  }, [desktopControls, zoomAtPoint])

  // 桌面键盘：空格按住拖动平移；+ / − 缩放，0 适应窗口，1 实际大小。
  useEffect(() => {
    const isTypingTarget = (target: EventTarget | null) => {
      const element = target as HTMLElement | null
      return Boolean(
        element &&
          (element.isContentEditable ||
            element.tagName === 'INPUT' ||
            element.tagName === 'TEXTAREA'),
      )
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isTypingTarget(event.target)) return
      // Esc 只退标注，不冒泡到预览的 Esc（否则会连预览一起关掉）。
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current()
        return
      }
      if (event.code === 'Space') {
        if (event.repeat) return
        event.preventDefault()
        spaceRef.current = true
        setSpaceHeld(true)
        return
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const box = boxRef.current
      if (!box || box.closest('[inert]')) return
      const scale = transformRef.current.scale
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomAtPoint(scale * IMAGE_ZOOM_BUTTON_STEP, { x: 0, y: 0 })
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault()
        zoomAtPoint(scale / IMAGE_ZOOM_BUTTON_STEP, { x: 0, y: 0 })
      } else if (event.key === '0') {
        event.preventDefault()
        fitToWindow()
      } else if (event.key === '1') {
        event.preventDefault()
        zoomAtPoint(nativeScaleRef.current, { x: 0, y: 0 })
      }
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return
      spaceRef.current = false
      setSpaceHeld(false)
    }
    const resetSpace = () => {
      spaceRef.current = false
      setSpaceHeld(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', resetSpace)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', resetSpace)
    }
  }, [fitToWindow, zoomAtPoint])

  // 双击 / 双击触摸：适应窗口 ↔ 100%。回 1 倍那一下要顺带回中：1 倍也能平移了，
  // 只按点击位置缩放会把偏移留下来。
  const handleDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const target = nextDoubleClickScale(
      transformRef.current.scale,
      nativeScaleRef.current,
      maxScaleRef.current,
    )
    if (target <= 1.0001) {
      fitToWindow()
      return
    }
    zoomAtPoint(target, pointFromClient(event.clientX, event.clientY))
  }

  /** 画布像素尺寸：原图按长边上限等比缩放，避免大图把内存顶爆。 */
  const canvasDims = useCallback(() => {
    const img = imageRef.current
    if (!img?.naturalWidth) return null
    const scale = Math.min(1, MAX_CANVAS_EDGE / Math.max(img.naturalWidth, img.naturalHeight))
    return {
      width: Math.max(1, Math.round(img.naturalWidth * scale)),
      height: Math.max(1, Math.round(img.naturalHeight * scale)),
    }
  }, [])

  /**
   * 基准笔宽（画布像素）：把「屏幕 4px」换算成画布像素，分母是这张图**当前**的显示宽度。
   *
   * 不能缓存：竖版图按高度缩，键盘一开一合会让显示宽度 133 ↔ 283，缓存旧值会让新笔粗一倍
   * （4 × 283/133 ≈ 8.5px）。已画好的笔画不受影响——它们在落笔时就把宽度冻结进 stroke.width 了，
   * 所以这里必须每次按当前 size.width 算。
   */
  const strokeSize = useCallback(() => {
    const dims = canvasDims()
    if (!dims || !size.width) return STROKE_WIDTH
    return STROKE_WIDTH * (dims.width / size.width)
  }, [canvasDims, size.width])

  const paintStrokes = useCallback(
    (ctx: CanvasRenderingContext2D, width: number, height: number) => {
      ctx.fillStyle = STROKE_COLOR
      const lineWeight = strokeSize()
      for (const stroke of strokesRef.current) {
        if (stroke.points.length === 0) continue
        const outline = getStroke(
          stroke.points.map((p) => [p.x * width, p.y * height] as [number, number]),
          {
            size: stroke.width > 0 ? stroke.width : lineWeight,
            thinning: 0.5,
            smoothing: 0.5,
            streamline: 0.5,
          },
        )
        if (outline.length === 0) continue
        ctx.fill(new Path2D(outlineToPath(outline)))
      }
    },
    [strokeSize],
  )

  const redraw = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    paintStrokes(ctx, canvas.width, canvas.height)
  }, [paintStrokes])

  /** 画布按（上限内的）原图分辨率建，CSS 缩放显示：放大到原图 1:1 也不糊。 */
  const syncCanvas = useCallback(() => {
    const canvas = canvasRef.current
    const dims = canvasDims()
    if (!canvas || !dims) return
    if (canvas.width !== dims.width || canvas.height !== dims.height) {
      canvas.width = dims.width
      canvas.height = dims.height
    }
    redraw()
  }, [canvasDims, redraw])

  // 按容器等比放下整张图（等价于 object-contain）：不放大超过 1:1，贴满内容区
  const fitToBox = useCallback(() => {
    const img = imageRef.current
    const box = boxRef.current
    if (!img || !box || !img.naturalWidth || !img.naturalHeight) return
    // 图片贴满内容区，不再自己加内边距（截图本身已经是从标题栏下方开始的内容）
    const availableWidth = Math.max(1, box.clientWidth)
    const availableHeight = Math.max(1, box.clientHeight)
    const scale = Math.min(
      1,
      availableWidth / img.naturalWidth,
      availableHeight / img.naturalHeight,
    )
    setSize({
      width: Math.max(1, Math.round(img.naturalWidth * scale)),
      height: Math.max(1, Math.round(img.naturalHeight * scale)),
    })
    syncCanvas()
  }, [syncCanvas])

  useEffect(() => {
    const box = boxRef.current
    fitToBox()
    // 图片走缓存时 onLoad 可能先于本 effect 触发，再补一帧量一次，避免没按容器缩放
    const raf = requestAnimationFrame(fitToBox)
    const observer = box ? new ResizeObserver(fitToBox) : null
    if (box && observer) observer.observe(box)
    window.addEventListener('resize', fitToBox)
    return () => {
      cancelAnimationFrame(raf)
      observer?.disconnect()
      window.removeEventListener('resize', fitToBox)
    }
  }, [fitToBox])

  useEffect(() => {
    syncCanvas()
  }, [syncCanvas])

  /**
   * 双指缩放 + 平移：单源公式（与 react-zoom-pan-pinch 的 handlePinchZoom 同构）。
   *
   * 之前有两个写入源（库的 pinch 算 scale、React 的 touchmove 算 translate），
   * 事件频率不同 + 双指距离永远有微小变化，高倍率下手指抖动会被放大成画面抖动。
   * 这里改成一次 touchmove 里同时算 S 与 T，公式是标准的「中点不动」变换：
   *   S = clamp(S0 * D / D0)
   *   T = M - center - ((M0 - center - T0) / S0) * S
   * 另加 0.2% 的缩放死区，把手指距离的细微抖动挡在外面。
   */
  const pinchRef = useRef<{
    scale: number
    x: number
    y: number
    mid: { x: number; y: number }
    distance: number
  } | null>(null)
  const touchMid = (touches: ArrayLike<{ clientX: number; clientY: number }>) => ({
    x: (touches[0].clientX + touches[1].clientX) / 2,
    y: (touches[0].clientY + touches[1].clientY) / 2,
  })
  const touchDistance = (touches: ArrayLike<{ clientX: number; clientY: number }>) =>
    Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY) ||
    1

  const onBoxTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 2) {
      pinchRef.current = null
      return
    }
    const current = transformRef.current
    pinchRef.current = {
      scale: current.scale,
      x: current.x,
      y: current.y,
      mid: touchMid(e.touches),
      distance: touchDistance(e.touches),
    }
  }

  const onBoxTouchMove = (e: React.TouchEvent) => {
    const start = pinchRef.current
    const box = boxRef.current
    if (e.touches.length !== 2 || !start || !box) return
    const current = transformRef.current
    const mid = touchMid(e.touches)
    // 最大缩放跟原图分辨率走（见 utils/image-zoom.ts），不再写死 4 倍。
    const maxScale = imageMaxScale(imageRef.current?.naturalWidth ?? 0, size.width)
    const rawScale = Math.min(
      maxScale,
      Math.max(1, (start.scale * touchDistance(e.touches)) / start.distance),
    )
    // 死区：相对变化小于 0.2% 当作手指抖动，沿用当前比例（累积够了会跨过去，不会卡死）
    const scale =
      Math.abs(rawScale - current.scale) / current.scale < 0.002 ? current.scale : rawScale
    const rect = box.getBoundingClientRect()
    const centerX = rect.left + rect.width / 2
    const centerY = rect.top + rect.height / 2
    const fx = (start.mid.x - centerX - start.x) / start.scale
    const fy = (start.mid.y - centerY - start.y) / start.scale
    applyTransform({
      scale,
      x: mid.x - centerX - fx * scale,
      y: mid.y - centerY - fy * scale,
    })
  }

  const toLocal = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current
    if (!canvas) return { x: 0, y: 0 }
    const rect = canvas.getBoundingClientRect()
    // 钳到 [0,1]：出界的笔画点不再靠 canvas 裁切兜底，显示与导出天然一致
    const clamp01 = (value: number) => Math.min(1, Math.max(0, value))
    return {
      x: clamp01((clientX - rect.left) / rect.width),
      y: clamp01((clientY - rect.top) / rect.height),
    }
  }, [])

  useImperativeHandle(ref, () => ({
    undo: () => {
      strokesRef.current.pop()
      onStrokeCountChange(strokesRef.current.length)
      redraw()
      return strokesRef.current.length
    },
    toBlob: () =>
      new Promise<Blob | null>((resolve) => {
        const img = imageRef.current
        const dims = canvasDims()
        if (!img || !dims) {
          // 静默成功不了：图没解码好 / 尺寸还没算出来，导出必失败，必须留下原因
          console.error('[ImageAnnotation] 生成标注图失败', {
            hasImg: !!img,
            naturalWidth: img?.naturalWidth ?? 0,
            sizeWidth: size.width,
          })
          return resolve(null)
        }
        // 按画布尺寸合成（原图，超过长边上限的等比缩小）：笔画是归一化坐标，位置与屏幕上一致
        const base = document.createElement('canvas')
        base.width = dims.width
        base.height = dims.height
        const ctx = base.getContext('2d')
        if (!ctx) {
          // 同一类静默口子：拿不到 2d context 就再也画不出东西，必须留痕
          console.error('[ImageAnnotation] 生成标注图失败：no 2d context', {
            canvasWidth: base.width,
            canvasHeight: base.height,
          })
          return resolve(null)
        }
        ctx.drawImage(img, 0, 0, base.width, base.height)
        paintStrokes(ctx, base.width, base.height)
        // 任何失败都必须让 Promise 落地：跨域图会污染画布，toDataURL 抛 SecurityError，
        // 若只挂 .then(resolve) 就会永久挂起（按钮一直是「保存中…」且关不掉）。
        void safeEncode(base, IMAGE_COMPRESS_JPEG_QUALITY).then(resolve)
      }),
  }))

  const beginStroke = (x: number, y: number) => {
    const stroke: Stroke = {
      points: [{ x, y }],
      // 落笔时的缩放：屏幕上笔迹粗细恒定，不随双指放大变粗
      width: strokeSize() / Math.max(1, transformRef.current.scale),
    }
    strokesRef.current.push(stroke)
    drawingRef.current = stroke
    onStrokeCountChange(strokesRef.current.length)
    redraw()
  }

  const onPointerDown = (e: React.PointerEvent) => {
    // 桌面平移：按住空格用左键拖，或直接用鼠标中键拖；都不落笔。
    if (e.button === 1 || (spaceRef.current && e.button === 0)) {
      // 中键在 Windows 上会触发自动滚动，必须拦掉。
      e.preventDefault()
      // 捕获指针：拖出图片区域后还能继续平移，pointerup 也不会丢。
      e.currentTarget.setPointerCapture?.(e.pointerId)
      panRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        baseX: transformRef.current.x,
        baseY: transformRef.current.y,
      }
      return
    }
    // 只有左键落笔；右键留给系统菜单，中键已走平移。
    if (e.button !== 0) return
    activePointersRef.current.add(e.pointerId)
    if (activePointersRef.current.size > 1) {
      // 第二指落下：只放弃「还没成笔」的待定笔画；已经画出来的保留
      pendingRef.current = null
      drawingRef.current = null
      return
    }
    pendingRef.current = { x: e.clientX, y: e.clientY, at: Date.now() }
  }

  const onPointerMove = (e: React.PointerEvent) => {
    const pan = panRef.current
    if (pan && pan.pointerId === e.pointerId) {
      applyTransform({
        scale: transformRef.current.scale,
        x: pan.baseX + (e.clientX - pan.startX),
        y: pan.baseY + (e.clientY - pan.startY),
      })
      return
    }
    // 双指缩放/平移期间不画
    if (activePointersRef.current.size > 1) return
    if (!activePointersRef.current.has(e.pointerId)) return

    const pending = pendingRef.current
    if (pending) {
      const moved = Math.hypot(e.clientX - pending.x, e.clientY - pending.y)
      const elapsed = Date.now() - pending.at
      if (elapsed < 60 && moved < 4) return
      pendingRef.current = null
      const local = toLocal(pending.x, pending.y)
      beginStroke(local.x, local.y)
    }
    if (drawingRef.current) {
      const local = toLocal(e.clientX, e.clientY)
      drawingRef.current.points.push(local)
      redraw()
    }
  }

  const onPointerEnd = (e: React.PointerEvent) => {
    if (panRef.current?.pointerId === e.pointerId) {
      panRef.current = null
      return
    }
    activePointersRef.current.delete(e.pointerId)
    pendingRef.current = null
    drawingRef.current = null
  }

  // pointerleave 只结束画线，不结束平移：平移已经捕获指针，拖出画布也要继续。
  const onPointerLeave = (e: React.PointerEvent) => {
    if (panRef.current?.pointerId === e.pointerId) return
    onPointerEnd(e)
  }

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      // select-none：画线 / 平移时不允许选中文字（Safari 需要 -webkit- 前缀，由 Tailwind 一起输出）
      className="absolute inset-0 z-40 flex select-none flex-col bg-white outline-none"
      // 浮层从视口顶开始盖（含状态栏区域），标题栏要让开安全区
      style={{ paddingTop: 'var(--safe-area-top)' }}
    >
      <div className="flex h-[52px] shrink-0 items-center justify-between border-b border-[#F0F0F0] px-4">
        <div className={cn('flex h-9 items-center', desktopControls ? 'w-[10.5rem]' : 'w-8')}>
          <button
            type="button"
            aria-label="关闭"
            // 不抢焦点：点 ✕ 不该顺手把键盘收起来
            onMouseDown={(event) => event.preventDefault()}
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center"
          >
            <X size={20} />
          </button>
        </div>
        <div className="min-w-0 flex-1 truncate px-3 text-center text-[15px] font-semibold">
          {title}
        </div>
        <div
          className={cn(
            'flex h-9 items-center justify-end',
            desktopControls ? 'w-[10.5rem]' : 'w-8',
          )}
        >
          {desktopControls && size.width > 0 ? (
            <ZoomControls
              scale={transform.scale}
              maxScale={maxScale}
              nativeScale={nativeScale}
              onZoomIn={() =>
                zoomAtPoint(transformRef.current.scale * IMAGE_ZOOM_BUTTON_STEP, { x: 0, y: 0 })
              }
              onZoomOut={() =>
                zoomAtPoint(transformRef.current.scale / IMAGE_ZOOM_BUTTON_STEP, { x: 0, y: 0 })
              }
              onFit={fitToWindow}
              onActualSize={() => zoomAtPoint(nativeScale, { x: 0, y: 0 })}
            />
          ) : null}
        </div>
      </div>
      <div
        ref={boxRef}
        // 和图片预览保持同一套展示逻辑：白底、图片贴满内容区（等价于 object-contain）
        className={cn(
          'relative flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden bg-white',
          spaceHeld ? 'cursor-grab active:cursor-grabbing' : 'cursor-crosshair',
        )}
        onDoubleClick={desktopControls ? handleDoubleClick : undefined}
        onTouchStart={onBoxTouchStart}
        onTouchMove={onBoxTouchMove}
        onTouchEnd={() => {
          pinchRef.current = null
        }}
      >
        <div
          className="relative"
          style={{
            width: size.width || undefined,
            height: size.height || undefined,
            transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
            transformOrigin: 'center center',
          }}
        >
          <img
            ref={imageRef}
            src={src}
            alt={title}
            // Server 的 /api/* 对 Android 壳 Origin(http://localhost) 回了 ACAO；
            // 不带这个属性，二次标注（图片来自 Server 绝对地址）会污染画布，导出必失败。
            crossOrigin="anonymous"
            className="block select-none"
            style={size.width > 0 ? { width: size.width, height: size.height } : undefined}
            onLoad={fitToBox}
            draggable={false}
          />
          <canvas
            ref={canvasRef}
            className="absolute inset-0 h-full w-full touch-none"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerEnd}
            onPointerCancel={onPointerEnd}
            onPointerLeave={onPointerLeave}
          />
        </div>
      </div>
    </div>
  )
})
