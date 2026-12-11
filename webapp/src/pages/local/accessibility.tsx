import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { APP_ENV, hostDisplayName } from '@/constants/env'
import type { LocalAccessibilityStatus } from '@/services/local-runtime'
import { Dot, type Tone } from './shared'

/** 无障碍服务这一行的展示：状态、说明、右侧动作。 */
export interface AccessibilityView {
  label: string
  tone: Tone
  description: string
  action: string | null
}

export function accessibilityInfo(status?: LocalAccessibilityStatus): AccessibilityView {
  if (!status?.supported) {
    return {
      label: '不支持',
      tone: 'idle',
      description: '需要 Android 11 及以上。',
      action: null,
    }
  }
  if (!status.enabled) {
    return {
      label: '未开启',
      tone: 'idle',
      description: '开启后，智能体可以截屏、读取并操作屏幕。',
      action: '去设置',
    }
  }
  if (!status.connected) {
    return {
      label: '未连接',
      tone: 'warn',
      description: '服务没有连上，去系统的「无障碍」里重新打开。',
      action: '去设置',
    }
  }
  return {
    label: '已开启',
    tone: 'ok',
    description: '开启后，智能体可以截屏、读取并操作屏幕。',
    action: '查看设置',
  }
}

/**
 * 无障碍服务行：和 ADB/虚拟屏幕同一套行结构。
 * 旧版原生没有 accessibility 字段时调用方不渲染，避免出现死入口。
 */
export function AccessibilityRow({
  status,
  onOpenGuide,
}: {
  status?: LocalAccessibilityStatus
  onOpenGuide: () => void
}) {
  if (!status) return null
  const view = accessibilityInfo(status)
  return (
    <div className="px-4 py-4">
      <div className="flex items-center gap-3">
        <p className="shrink-0 text-[17px] leading-6 text-foreground">无障碍服务</p>
        <span className="flex items-center gap-1.5">
          <Dot tone={view.tone} />
          <span className="text-[14px] leading-5 text-muted-foreground">{view.label}</span>
        </span>
        <div className="ml-auto shrink-0">
          {view.action ? (
            <Button variant="secondary" onClick={onOpenGuide}>
              {view.action}
            </Button>
          ) : null}
        </div>
      </div>
      <p className="mt-1 text-[15px] leading-6 text-muted-foreground">{view.description}</p>
    </div>
  )
}

/**
 * 无障碍服务详情：能力 + 开启方法 + 系统限制。
 *
 * <p>行上的「去设置」先打开这里，底部的「去设置」再跳系统设置；
 * 和「后台运行」卡的 KeepAliveGuide 是同一套交互。
 */
const ACCESSIBILITY_STEP_KEYS = ['settings', 'app', 'switch']

export function AccessibilityGuide({
  open,
  onOpenChange,
  status,
  onOpenSettings,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  status?: LocalAccessibilityStatus
  onOpenSettings: () => void
}) {
  const enabled = status?.enabled ?? false
  const connected = status?.connected ?? false
  const appName = hostDisplayName(APP_ENV)
  let description: React.ReactNode
  let steps: React.ReactNode[] = []
  if (!enabled) {
    description = '智能体可以截屏、读取并操作屏幕，不需要每次授权。'
    steps = [
      '打开系统的「设置」→「无障碍」。',
      <>
        在「已下载的应用」里点
        <span className="whitespace-nowrap">「{appName}」</span>。
      </>,
      '打开开关，按系统提示允许。小米/澎湃系统会多一步风险确认。',
    ]
  } else if (!connected) {
    description = '服务没有连上，去系统的「无障碍」里重新打开。'
  } else {
    description = (
      <>
        已开启。要关闭，在系统的「无障碍」里关掉
        <span className="whitespace-nowrap">「{appName}」</span>。
      </>
    )
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      variant="content"
      title="无障碍服务"
      description={description}
      footer={
        <Button size="lg" onClick={onOpenSettings}>
          去设置
        </Button>
      }
    >
      {steps.length > 0 ? (
        <ol className="mt-1">
          {steps.map((step, index) => (
            <li
              key={ACCESSIBILITY_STEP_KEYS[index]}
              className="mt-3 flex gap-3 text-[15px] leading-[25px]"
            >
              <span className="w-4 shrink-0 font-semibold text-muted-foreground">{index + 1}</span>
              <span className="min-w-0 text-foreground">{step}</span>
            </li>
          ))}
        </ol>
      ) : null}
      <p className="mt-5 text-[14px] leading-5 text-muted-foreground">
        部分应用和息屏时只能截到黑图，这是系统限制。
      </p>
    </Modal>
  )
}
