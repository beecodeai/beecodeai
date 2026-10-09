import { PlayButton, PlaybackRateButton, SeekButton, Time, TimeSlider } from '@videojs/react'
import { Maximize2, Minimize2, Pause, Play } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Forward10Icon, Replay10Icon } from './media-seek-icons'

interface MediaControlsProps {
  /** 视频用 dark（黑底白字），音频用 light（浅色底深字）。 */
  tone: 'dark' | 'light'
  immersive?: boolean
  onToggleImmersive?: () => void
  /** 只有视频有全屏入口；音频不给全屏。 */
  showFullscreen?: boolean
}

/**
 * 视频/音频共用的两行控制条：
 * 第一行 当前时间 / 拖动进度条（含缓冲段）/ 总时长；
 * 第二行 播放/暂停、-10 秒、+10 秒、倍速（左侧同组），视频再加右侧全屏。
 *
 * 按钮、进度条与图标用 Video.js 10 官方组件与既有图标库（lucide-react）；
 * ±10 秒用 Material Icons 官方 replay_10 / forward_10（见 media-seek-icons.tsx）。
 * 行为、键盘与无障碍由库提供；这里只负责样式与布局。
 */
export function MediaControls({
  tone,
  immersive = false,
  onToggleImmersive,
  showFullscreen = false,
}: MediaControlsProps) {
  const dark = tone === 'dark'
  const timeClass = cn(
    'shrink-0 text-xs tabular-nums',
    dark ? 'text-white/90' : 'text-muted-foreground',
  )
  const buttonClass = cn(
    'flex size-11 shrink-0 items-center justify-center rounded-lg transition-transform active:scale-95',
    dark ? 'text-white' : 'text-foreground',
  )

  return (
    <>
      <div className="flex items-center gap-2">
        <Time.Value type="current" className={timeClass} />
        <TimeSlider.Root className="relative flex h-11 flex-1 cursor-pointer items-center">
          <TimeSlider.Track
            className={cn(
              'relative h-1 w-full rounded-full',
              dark ? 'bg-white/20' : 'bg-slate-200',
            )}
          >
            <TimeSlider.Buffer
              className={cn(
                'absolute inset-y-0 left-0 rounded-full',
                dark ? 'bg-white/30' : 'bg-slate-300',
              )}
              style={{ width: 'var(--media-slider-buffer, 0%)' }}
            />
            <TimeSlider.Fill
              className="absolute inset-y-0 left-0 rounded-full bg-primary"
              style={{ width: 'var(--media-slider-fill, 0%)' }}
            />
          </TimeSlider.Track>
          <TimeSlider.Thumb
            className="absolute top-1/2 size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary"
            style={{ left: 'var(--media-slider-fill, 0%)' }}
          />
        </TimeSlider.Root>
        <Time.Value type="duration" className={timeClass} />
      </div>
      <div className="flex items-center gap-2">
        <PlayButton
          render={(props, state) => (
            <button
              {...props}
              className={cn(buttonClass, 'rounded-full bg-primary text-primary-foreground')}
            >
              {state.paused ? <Play size={24} /> : <Pause size={24} />}
            </button>
          )}
        />
        <SeekButton
          seconds={-10}
          render={(props) => (
            <button {...props} className={buttonClass} aria-label="后退 10 秒">
              <Replay10Icon className="size-6" />
            </button>
          )}
        />
        <SeekButton
          seconds={10}
          render={(props) => (
            <button {...props} className={buttonClass} aria-label="前进 10 秒">
              <Forward10Icon className="size-6" />
            </button>
          )}
        />
        <PlaybackRateButton
          render={(props, state) => (
            <button
              {...props}
              className={cn(buttonClass, 'text-[16px] font-semibold tabular-nums')}
            >
              {state.rate}×
            </button>
          )}
        />
        {showFullscreen && (
          <>
            <div className="flex-1" />
            <button
              type="button"
              className={buttonClass}
              onClick={onToggleImmersive}
              aria-label={immersive ? '退出全屏' : '全屏'}
            >
              {immersive ? <Minimize2 size={24} /> : <Maximize2 size={24} />}
            </button>
          </>
        )}
      </div>
    </>
  )
}
