import { Loader2, Plug, Power, ShieldCheck } from 'lucide-react'
import { BrandMark } from '@/components/brand-mark'
import { Button, Switch } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import type {
  LocalAdbState,
  LocalAddressType,
  LocalAutoStartPlatform,
  LocalBrowserState,
  LocalDaemonState,
  LocalScreenState,
} from '@/services/local-runtime'

/**
 * 本机页与接入模式页共用的展示件。
 *
 * 两个页面回答的是同一类问题（在不在跑、能不能用、去哪设置），共用同一套卡片、
 * 状态点和说明文案，避免同一状态在两处各写一套。
 */

export type Tone = 'ok' | 'warn' | 'bad' | 'idle'

export const ADDRESS_LABEL: Record<LocalAddressType, string> = {
  wifi: 'Wi-Fi',
  ethernet: '有线',
  usb: 'USB',
  hotspot: '热点',
  vpn: '私有网络',
  unknown: '其他网络',
}

export function Dot({ tone }: { tone: Tone }) {
  const color =
    tone === 'ok'
      ? 'bg-success'
      : tone === 'warn'
        ? 'bg-amber-500'
        : tone === 'bad'
          ? 'bg-destructive'
          : 'bg-muted-foreground/40'
  return <span className={`size-1.5 shrink-0 rounded-full ${color}`} />
}

export function Card({ children }: { children: React.ReactNode }) {
  return (
    <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-background">
      {children}
    </div>
  )
}

export function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="mb-3 text-xl font-semibold text-foreground">{title}</h2>
      {children}
    </section>
  )
}

export function ServiceRow({
  label,
  children,
  action,
}: {
  label: string
  children?: React.ReactNode
  action?: React.ReactNode
}) {
  return (
    <div className="flex min-h-14 items-center gap-3 px-4 py-3.5">
      <p className="shrink-0 text-[17px] leading-6 text-foreground">{label}</p>
      <div className="flex min-w-0 items-center gap-1.5">{children}</div>
      {action ? <div className="ml-auto shrink-0">{action}</div> : null}
    </div>
  )
}

export const DAEMON_LABEL: Record<LocalDaemonState, { label: string; tone: Tone }> = {
  running: { label: '已接入', tone: 'ok' },
  starting: { label: '接入中', tone: 'warn' },
  stopped: { label: '未接入', tone: 'warn' },
  unconfigured: { label: '未接入', tone: 'warn' },
}

export function adbInfo(state: LocalAdbState): { label: string; tone: Tone } {
  switch (state) {
    case 'connected':
      return { label: '已连接', tone: 'ok' }
    case 'waiting_pair':
      return { label: '等待配对', tone: 'warn' }
    case 'off':
      return { label: '未开启', tone: 'idle' }
    case 'disabled':
      return { label: '已关闭', tone: 'idle' }
    case 'not_ready':
      return { label: '不可用', tone: 'warn' }
    case 'searching':
      return { label: '连接中', tone: 'warn' }
    case 'needs_pair':
      return { label: '需要配对', tone: 'warn' }
    default:
      return { label: '未连接', tone: 'warn' }
  }
}

/** 设备控制状态对应的说明；状态多，不用嵌套三元。 */
export function adbDescription(
  state: LocalAdbState,
  host: 'server' | 'daemon' = 'server',
  paired = false,
  runtimeStarting = false,
): string {
  switch (state) {
    case 'not_ready':
      if (host === 'daemon' && runtimeStarting) {
        return '接入器正在启动，运行环境就绪后才能用设备控制。'
      }
      return host === 'daemon'
        ? '先启动接入器，运行环境就绪后才能用设备控制。'
        : '先启动本机服务，运行环境就绪后才能用设备控制。'
    case 'off': {
      const base = '开启后，智能体可以操作这台手机：截图、点按、安装应用。'
      return paired ? base + ' 手机重启后系统会关闭无线调试，需要在设置里重新打开。' : base
    }
    case 'connected':
      return '智能体可以操作这台手机：截图、点按、安装应用。'
    case 'disabled':
      return '智能体不能操作这台手机。'
    case 'waiting_pair':
      return '无线调试的配对弹窗已经打开，接着填 6 位配对码。'
    case 'searching':
      return '正在连接这台手机…'
    case 'needs_pair':
      return '配对已失效，重新配对后才能操作这台手机。'
    default:
      return '没找到无线调试端口。正在自动重试；一直连不上可以重新配对。'
  }
}

export type AdbSheetMode = 'enable' | 'pair' | 'continue'

/** 配对弹层的模式：首次开启 / 已开配对弹窗的继续配对 / 失败后的重新配对。 */
export function adbSheetMode(state: LocalAdbState): AdbSheetMode {
  if (state === 'off') return 'enable'
  if (state === 'waiting_pair') return 'continue'
  return 'pair'
}

/**
 * 设备控制卡片右侧的动作；两个入口（本机页/接入器页）共用，避免同一个状态两种按钮。
 * null = 这个状态没有可点的动作（连接中/不可用）。
 */
export function adbAction(state: LocalAdbState): string | null {
  switch (state) {
    case 'connected':
      return '关闭'
    case 'disabled':
      return '开启'
    case 'off':
      return '开启无线调试'
    case 'waiting_pair':
      return '继续配对'
    case 'needs_pair':
    case 'disconnected':
      return '重新配对'
    default:
      return null
  }
}

/** 虚拟屏幕 / 浏览器入口的文案：description 给卡片，hint 给查看器空态。 */
export interface ViewerInfo {
  label: string
  tone: Tone
  description: string
  hint: string
}

/**
 * 设备控制没连上时，虚拟屏幕要先解决上一行的问题。
 * 四种未连接状态各说各的下一步，不能都写成「开启设备控制」。
 */
export function needsDeviceControl(
  device: LocalAdbState,
  host: 'server' | 'daemon' = 'server',
): string {
  switch (device) {
    case 'off':
    case 'disabled':
      return '先在上一行开启设备控制。'
    case 'waiting_pair':
      return '先在上一行完成配对。'
    case 'not_ready':
      // 两个模式的入口不同：接入器模式没有「本机服务」，指错名字用户找不到。
      return host === 'daemon' ? '先按上一行的提示启动接入器。' : '先按上一行的提示启动本机服务。'
    case 'searching':
      return '先等设备控制连上。'
    case 'needs_pair':
      return '先在上一行重新配对。'
    case 'disconnected':
      return '先等设备控制自动重试；一直连不上可重新配对。'
    default:
      return '先在上一行开启设备控制。'
  }
}

/** 虚拟屏幕入口与查看器空态：设备控制没连上时先说上一行要做什么。 */
export function screenInfo(
  state: LocalScreenState,
  device: LocalAdbState,
  host: 'server' | 'daemon' = 'server',
): ViewerInfo {
  if (device !== 'connected') {
    const text = needsDeviceControl(device, host)
    return { label: '需要设备控制', tone: 'idle', description: text, hint: text }
  }
  switch (state) {
    case 'on':
      return {
        label: '已打开',
        tone: 'ok',
        description: '这块屏已打开，智能体操作时你能看到。',
        hint: '',
      }
    case 'unsupported':
      return {
        label: '当前系统不支持',
        tone: 'warn',
        description: '需要 Android 13 及以上。',
        hint: '这台手机的系统版本不支持虚拟屏幕。',
      }
    default:
      return {
        label: '未打开',
        tone: 'idle',
        description: '智能体在这块屏里操作 App，不占你的屏幕。',
        hint: '智能体开始操作后，这里会显示画面。',
      }
  }
}

/** 浏览器入口与查看器空态。 */
export function browserInfo(state: LocalBrowserState): ViewerInfo {
  switch (state) {
    case 'running':
      return {
        label: '已打开',
        tone: 'ok',
        description: '浏览器已打开，智能体打开网页时你能看到。',
        hint: '',
      }
    case 'starting':
      return {
        label: '正在启动',
        tone: 'warn',
        description: '浏览器正在启动，完成后可以查看。',
        hint: '浏览器正在启动，完成后这里会显示画面。',
      }
    case 'unavailable':
      return {
        label: '不可用',
        tone: 'bad',
        description: '浏览器没有启动。智能体使用时会自动启动。',
        hint: '浏览器没有启动。智能体使用时会自动启动。',
      }
    case 'unsupported':
      return {
        label: '当前系统不支持',
        tone: 'warn',
        description: '需要 Android 9 及以上。',
        hint: '这台手机的系统版本不支持浏览器控制。',
      }
    default:
      return {
        label: '未运行',
        tone: 'idle',
        description: '智能体可以在这里打开网页，不占你的屏幕。',
        hint: '智能体打开网页后，这里会显示画面。',
      }
  }
}

/** 地址类型的补充说明；只有需要对方网络条件一致的类型才有。 */
export function addressHint(type: LocalAddressType): string {
  if (type === 'vpn') return ' · 需要对方也在同一私有网络'
  if (type === 'wifi') return ' · 需要对方也在同一个 Wi-Fi'
  return ''
}

/**
 * 首屏/启动中的同一个起点：按设计稿的绝对坐标对齐（852 帧：logo 视觉顶 273、标题顶 347、
 * 按钮底 532）。两个状态共用，切换时 logo 和标题不跳。270 是从 WebView 顶算的绝对位置，
 * 减去状态栏高度是因为 HeroShell 本身已经落在安全区里面。
 */
const HERO_TOP = 'calc(270px - var(--safe-area-top))'

export function HeroShell({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="flex h-full flex-col items-center overflow-auto px-6 text-center"
      style={{
        paddingTop: HERO_TOP,
        paddingBottom: 'calc(1rem + var(--safe-area-bottom))',
      }}
    >
      {children}
    </div>
  )
}

export function Brand() {
  return <BrandMark className="h-auto w-[76px] text-brand" />
}

function KeepAliveStep({
  icon,
  title,
  description,
}: {
  icon: React.ReactNode
  title: string
  description: string
}) {
  return (
    <div className="flex gap-3">
      <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-[17px] leading-6 font-medium text-foreground">{title}</p>
        <p className="mt-1 text-[15px] leading-6 text-muted-foreground">{description}</p>
      </div>
    </div>
  )
}

/** 「保持运行」的引导层：锁屏要稳定跑，最要紧的是插电和关省电限制。 */
export function KeepAliveGuide({
  open,
  onOpenChange,
  onOpenSettings,
  description,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpenSettings: () => void
  /** 两种用法对「谁在跑」的说法不同，说明由调用方给。 */
  description: string
}) {
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      variant="content"
      title="保持后台运行"
      description={description}
      footer={
        <Button size="lg" onClick={onOpenSettings}>
          去设置
        </Button>
      }
    >
      <div className="space-y-8">
        <KeepAliveStep
          icon={<Plug size={18} />}
          title="保持插电"
          description="长期运行请插电，避免手机进入休眠。"
        />
        <KeepAliveStep
          icon={<ShieldCheck size={18} />}
          title="关闭省电限制"
          description="在系统设置里允许本应用「无限制」运行。"
        />
        <KeepAliveStep
          icon={<Power size={18} />}
          title="允许自启动和后台活动"
          description="在系统设置或手机管家里，把本应用设为允许自启动、允许后台活动。"
        />
      </div>
    </Modal>
  )
}

/**
 * 「后台运行」卡：省电设置 + 开机自启开关。
 *
 * 两个页面共用同一张卡，区别只在锁屏/重启后「谁继续跑」的说明：
 * 服务模式说其他设备，接入模式说服务器派任务。
 */
export function KeepAliveCard({
  mode,
  batteryIgnoring,
  autoStart,
  busy,
  phantomGuard,
  phantomGuardBusy,
  adbState,
  paired,
  serviceRunning,
  onOpenGuide,
  onAutoStartChange,
  onPhantomGuardChange,
}: {
  mode: 'server' | 'daemon'
  batteryIgnoring: boolean
  autoStart: boolean
  busy: boolean
  phantomGuard: { enabled: boolean; writable: boolean }
  phantomGuardBusy: boolean
  /** 和设备控制卡同一来源的连接状态：needs_pair 表示配对已失效，需要重新配对。 */
  adbState: LocalAdbState
  /** 是否配对过：配对过只是没开无线调试，不能再让用户重配一次。 */
  paired: boolean
  /** 本机服务是否在跑：没跑时改不了系统设置，提示也不同。 */
  serviceRunning: boolean
  onOpenGuide: () => void
  onAutoStartChange: (enabled: boolean) => void
  onPhantomGuardChange: (enabled: boolean) => void
}) {
  let batteryText: string
  if (batteryIgnoring) {
    batteryText =
      mode === 'daemon' ? '锁屏后，任务不停，服务器照常派任务' : '锁屏后，任务不停，其他设备照常连'
  } else {
    batteryText =
      mode === 'daemon'
        ? '锁屏后，任务可能停，服务器也派不了任务'
        : '锁屏后，任务可能停，其他设备也可能连不上'
  }
  let autoStartOffText: string
  if (mode === 'daemon') {
    autoStartOffText = '开启后，手机重启会自动启动，服务器照常派任务'
  } else {
    autoStartOffText = '开启后，手机重启会自动启动，其他设备照常连接'
  }

  return (
    <Section title="后台运行">
      <Card>
        <div className="px-4 py-4">
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-1.5">
              <Dot tone={batteryIgnoring ? 'ok' : 'warn'} />
              <span className="text-[14px] leading-5 text-muted-foreground">
                {batteryIgnoring ? '已设置' : '未设置'}
              </span>
            </span>
            <div className="ml-auto shrink-0">
              <Button variant="secondary" onClick={onOpenGuide}>
                {batteryIgnoring ? '查看设置' : '去设置'}
              </Button>
            </div>
          </div>
          <p className="mt-1 text-[15px] leading-6 text-muted-foreground">{batteryText}</p>
        </div>

        <div className="px-4 py-4">
          <div className="flex items-center gap-3">
            <p className="text-[17px] leading-6 text-foreground">开机自启</p>
            <div className="ml-auto shrink-0">
              <Switch
                checked={autoStart}
                disabled={busy}
                aria-label="开机自启"
                onCheckedChange={onAutoStartChange}
              />
            </div>
          </div>
          <p className="mt-1 text-[15px] leading-6 text-muted-foreground">
            {autoStart ? (
              <>
                手机重启后会自动启动，系统里要允许
                <span className="whitespace-nowrap">「自启动」</span>和
                <span className="whitespace-nowrap">「后台活动」</span>
              </>
            ) : (
              autoStartOffText
            )}
          </p>
        </div>

        <div className="px-4 py-4">
          <div className="flex items-center gap-3">
            <p className="text-[17px] leading-6 text-foreground">解除后台进程限制</p>
            <div className="ml-auto shrink-0">
              <Switch
                checked={phantomGuard.enabled}
                disabled={phantomGuardBusy}
                aria-label="解除后台进程限制"
                onCheckedChange={onPhantomGuardChange}
              />
            </div>
          </div>
          <p className="mt-1 flex items-center gap-1.5 text-[15px] leading-6 text-muted-foreground">
            {phantomGuardBusy ? <Loader2 className="size-3.5 animate-spin" /> : null}
            {phantomGuardText({
              enabled: phantomGuard.enabled,
              busy: phantomGuardBusy,
              turningOn: !phantomGuard.enabled,
              writable: phantomGuard.writable,
              adbState,
              paired,
              serviceRunning,
            })}
          </p>
        </div>
      </Card>
    </Section>
  )
}

/**
 * 「解除后台进程限制」这一行的说明。
 *
 * 关的时候把因果说全（数量限制 → 结束子进程 → 本机服务掉线），用户才知道这行跟掉线有关；
 * 开的时候用「不会因此被结束」限定在数量限制这一条，不说成「再也不会被杀」。
 * 不可写时先看服务在不在跑，再看配对是否失效，最后才归到「打开无线调试并配对」：
 * 三个原因对应三种用户动作，不能混成一句。
 */
export function phantomGuardText(state: {
  enabled: boolean
  busy: boolean
  turningOn: boolean
  writable: boolean
  adbState: LocalAdbState
  paired: boolean
  serviceRunning: boolean
}): string {
  if (state.busy) return state.turningOn ? '正在解除…' : '正在恢复…'
  if (state.enabled) return '限制已解除，本机后台进程不会因此被结束；卸载 App 后仍保持'
  if (state.writable) return '系统限制后台进程数量，超出时会结束它们，本机服务可能掉线'
  // 没在跑服务时写不了系统设置：这个原因和无线调试无关，先说清楚，别让用户去折腾配对。
  if (!state.serviceRunning) return '启动服务后才能设置'
  // 与设备控制卡同一来源：配对失效就走重新配对，不能只说「打开无线调试」。
  if (state.adbState === 'needs_pair') return '配对已失效，需要重新配对'
  // 配对过、只是无线调试没开：只差打开开关，别再让用户重配一次。
  if (state.paired) return '打开「无线调试」后才能设置'
  return '需要开启「无线调试」并配对后才能设置'
}

/**
 * 打开「开机自启」后的系统引导：应用开关只是第一步，
 * 系统「自启动」不允许时重启后仍然不会起，必须把下一步说清楚。
 *
 * 平台只决定文案和按钮：华为的开关在手机管家，其他机型在应用信息页；
 * 打开哪一页由原生处理，组件不参与判断。
 */
export function AutoStartGuide({
  open,
  onOpenChange,
  platform,
  onOpenSettings,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  platform: LocalAutoStartPlatform
  onOpenSettings: () => void
}) {
  const huawei = platform === 'huawei'
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      variant="content"
      fitContent
      title="开机自启已开启"
      description={
        huawei ? (
          <>
            {'还需要在 '}
            <span className="whitespace-nowrap">手机管家</span>
            {' → '}
            <span className="whitespace-nowrap">应用启动管理</span>
            {' 里找到'}
            <span className="whitespace-nowrap">本应用</span>
            {'，关闭'}
            <span className="whitespace-nowrap">「自动管理」</span>
            {'，允许'}
            <span className="whitespace-nowrap">「自启动」</span>
            {'和'}
            <span className="whitespace-nowrap">「后台活动」</span>
            {'。否则重启手机后不会自动启动。'}
          </>
        ) : (
          <>
            {'还需要在系统设置里允许本应用'}
            <span className="whitespace-nowrap">「自启动」</span>
            {'，否则重启手机后不会自动启动。'}
          </>
        )
      }
      footer={
        <Button size="lg" onClick={onOpenSettings}>
          {huawei ? '打开手机管家' : '去设置'}
        </Button>
      }
    />
  )
}
