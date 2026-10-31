/**
 * 电脑详情 — Gitea 身份（小卡片 + Bottom Sheet）
 *
 * 小卡片只回答「能不能用」：状态 + 一句能力（由 status/messages 推导，不重算事实）。
 * 详情、配置、清除都在同一个 Drawer 内；清除二次确认也在同一 Sheet 切换，不叠覆盖层
 * （避免 Android 返回键先关外层）。
 *
 * 配置是异步的：点击立即进入「配置中」（本地 pending，不等 RPC 返回），拿到
 * status=configuring 后每 3s 轮询 computer/giteaStatus；轮询归属卡片，下滑关闭 Sheet /
 * 切走再回来都继续。5 分钟硬上限独立于在线状态与轮询计时（设备离线也继续走），
 * 到点进入「配置超时」态；[刷新] 重读并按新窗口重新计时。
 *
 * 失败信息直接用 configure/clear 返回的 GiteaStatus（Server 侧 error 只在该响应里），
 * 不再补一次 status 刷新；入口按 messages[].code 给唯一正确的动作。重新配置失败且设备
 * 仍处于 ready/partial 时，详情与 [清除 Gitea 身份] 一并保留，并注明「原有配置仍可用」。
 */
import { ChevronRight, GitFork, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import type { GiteaMessage, GiteaStatus } from '@/lib/schemas/gitea-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { openGiteaSso } from '@/utils/open-gitea-sso'

const POLL_INTERVAL_MS = 3_000
const POLL_TIMEOUT_MS = 5 * 60 * 1000
/** 配置前必然出现、不作为用户「问题」展示的 message code。 */
const PRE_CONFIGURE_MESSAGE_CODES = new Set(['gitea_tea_missing', 'gitea_tea_login_missing'])
/** 需要用「去 Git 配置」修服务端配置的 error：重试永远不会好。 */
const GIT_CONFIG_ERROR_CODES = new Set([
  'gitea_not_configured',
  'gitea_config_incomplete',
  'gitea_service_token_invalid',
])

interface GiteaSectionProps {
  computerId: number
  ownerUserId: number | null
  myUserId: number | null
  isSuperAdmin: boolean
  /** 设备所有者显示名（computer/get）；Sheet 里「电脑所有者」一行的唯一来源。 */
  ownerDisplayName: string | null
  /** null = 电脑状态未知（还在读取）；false = 已确认离线。 */
  online: boolean | null
}

type ActionKind = 'configure' | 'clear'
type SheetMode = 'detail' | 'clear-confirm'

function stepText(step: GiteaStatus['step']): string {
  switch (step) {
    case 'netrc':
    case 'git-identity':
      return '正在写入本机凭据…'
    case 'tea-install':
      return '正在安装 tea（约 27MiB）…'
    case 'tea-login':
      return '正在登录 tea…'
    default:
      return '正在配置…'
  }
}

/** 由 status 事实推导的一句能力；未配置/配置中不展示。 */
function capabilityText(status: GiteaStatus): string | null {
  if (status.status !== 'partial' && status.status !== 'ready') return null
  const canPush = status.gitIdentity !== 'unset'
  const canPr = status.tea === 'loggedIn'
  if (canPush && canPr) return '可推代码、可开 PR'
  if (canPush) return '可推代码；PR 功能不可用'
  if (canPr) return '可开 PR；未设置 git 提交身份'
  return '未设置 git 提交身份、PR 功能不可用'
}

function capabilityWarning(status: GiteaStatus): boolean {
  return status.gitIdentity === 'unset' || status.tea !== 'loggedIn'
}

function gitIdentityRow(identity: GiteaStatus['gitIdentity']): { value: string; note?: string } {
  switch (identity) {
    case 'setOwner':
      return { value: '已设置（与电脑所有者一致）' }
    case 'setOther':
      // 「保留原有配置」放到值下的说明行，避免右侧换行后落成孤字。
      return { value: '已设置（与电脑所有者不同）', note: '保留原有配置' }
    default:
      return { value: '未设置' }
  }
}

function teaText(tea: GiteaStatus['tea']): string {
  switch (tea) {
    case 'loggedIn':
      return '已登录'
    case 'installed':
      return '已安装，未登录'
    default:
      return '未安装'
  }
}

function messageTone(level: GiteaMessage['level']): string {
  if (level === 'error') return 'text-destructive'
  if (level === 'warning') return 'text-amber-700'
  return 'text-muted-foreground'
}

function MessageList({ messages }: { messages: GiteaMessage[] }) {
  if (messages.length === 0) return null
  return (
    <div className="space-y-1">
      {messages.map((entry) => (
        <p key={entry.code} className={cn('text-xs leading-5', messageTone(entry.level))}>
          {entry.level === 'info' ? 'ⓘ ' : '⚠ '}
          {entry.message}
        </p>
      ))}
    </div>
  )
}

function InfoRow({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="flex items-start justify-between gap-3 py-2.5 text-sm">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <div className="min-w-0 text-right">
        <div className="text-foreground">{value}</div>
        {note && <div className="mt-0.5 text-xs leading-4 text-muted-foreground">{note}</div>}
      </div>
    </div>
  )
}

function DetailRows({
  status,
  ownerDisplayName,
}: {
  status: GiteaStatus
  ownerDisplayName: string | null
}) {
  const identity = gitIdentityRow(status.gitIdentity)
  return (
    <div className="divide-y divide-border">
      <InfoRow label="Gitea 账号" value={status.giteaUsername ?? '—'} />
      <InfoRow label="电脑所有者" value={ownerDisplayName ?? '—'} />
      <InfoRow label="git 提交身份" value={identity.value} note={identity.note} />
      <InfoRow label="tea" value={teaText(status.tea)} />
    </div>
  )
}

export function GiteaSection({
  computerId,
  ownerUserId,
  myUserId,
  isSuperAdmin,
  ownerDisplayName,
  online,
}: GiteaSectionProps) {
  const navigate = useNavigate()
  const [status, setStatus] = useState<GiteaStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<{ message: string; code?: string } | null>(null)
  const [pending, setPending] = useState<ActionKind | null>(null)
  const [lastAction, setLastAction] = useState<ActionKind>('configure')
  const [sheetOpen, setSheetOpen] = useState(false)
  const [sheetMode, setSheetMode] = useState<SheetMode>('detail')
  const [pollTimedOut, setPollTimedOut] = useState(false)
  const [configuringStartedAt, setConfiguringStartedAt] = useState<number | null>(null)
  const [openingGitea, setOpeningGitea] = useState(false)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const configuring = pending === 'configure' || status?.status === 'configuring'

  const load = useCallback(async () => {
    if (online !== true) return
    setLoading(true)
    setLoadError(null)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接服务器')
      const next = await client.computer.giteaStatus({ computerId })
      if (!aliveRef.current) return
      setStatus(next)
    } catch (error) {
      if (!aliveRef.current) return
      setLoadError(errorText(error))
    } finally {
      if (aliveRef.current) setLoading(false)
    }
  }, [computerId, online])

  useEffect(() => {
    if (online !== true) {
      // 保留最后一次 status：卡片/Sheet 由 online 优先展示离线，但「配置中」的 5 分钟
      // 硬上限必须继续计时，不能因为离线把 configuring 清掉。
      setLoadError(null)
      setLoading(false)
      return
    }
    void load()
  }, [online, load])

  // 「配置中」起点：离开配置中即清零；刷新会显式重设，从而开启新的 5 分钟窗口。
  useEffect(() => {
    if (!configuring) {
      setConfiguringStartedAt(null)
      setPollTimedOut(false)
      return
    }
    setConfiguringStartedAt((prev) => prev ?? Date.now())
  }, [configuring])

  // 5 分钟硬上限：独立于在线状态与轮询；设备离线也继续计时，保证超时态可达。
  useEffect(() => {
    if (!configuring || configuringStartedAt === null || pollTimedOut) return
    const remaining = configuringStartedAt + POLL_TIMEOUT_MS - Date.now()
    if (remaining <= 0) {
      setPollTimedOut(true)
      return
    }
    const timer = window.setTimeout(() => setPollTimedOut(true), remaining)
    return () => window.clearTimeout(timer)
  }, [configuring, configuringStartedAt, pollTimedOut])

  // 轮询归属卡片：拿到 configuring 且在线才每 3s 读一次；Sheet 开关不影响。
  useEffect(() => {
    if (!configuring || pollTimedOut) return
    if (online !== true) return
    if (status?.status !== 'configuring') return
    const timer = window.setInterval(() => {
      const client = getClient()
      if (!client) return
      void client.computer
        .giteaStatus({ computerId })
        .then((next) => {
          if (aliveRef.current) setStatus(next)
        })
        .catch(() => {
          // 网络抖动保留「配置中」；离线时轮询暂停，5 分钟上限继续计时。
        })
    }, POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [configuring, online, status?.status, computerId, pollTimedOut])

  const isOwner = myUserId !== null && ownerUserId !== null && myUserId === ownerUserId
  const errorMsg = status?.messages.find((entry) => entry.level === 'error')
  const nonErrorMessages = (status?.messages ?? []).filter((entry) => entry.level !== 'error')
  const visiblePreConfigureMessages = nonErrorMessages.filter(
    (entry) => !PRE_CONFIGURE_MESSAGE_CODES.has(entry.code),
  )

  async function configure() {
    if (pending) return
    setPending('configure')
    setLastAction('configure')
    setActionError(null)
    setPollTimedOut(false)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接服务器')
      const result = await client.computer.giteaConfigure({ computerId })
      if (!aliveRef.current) return
      setStatus(result)
    } catch (error) {
      if (!aliveRef.current) return
      setActionError({
        message: errorText(error),
        code: isSdkError(error) ? error.code : undefined,
      })
    } finally {
      if (aliveRef.current) setPending(null)
    }
  }

  async function clear() {
    if (pending) return
    setPending('clear')
    setLastAction('clear')
    setActionError(null)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接服务器')
      const result = await client.computer.giteaClear({ computerId })
      if (!aliveRef.current) return
      setStatus(result)
      setSheetMode('detail')
      if (!result.messages.some((entry) => entry.level === 'error'))
        toast.success('Gitea 身份已清除')
    } catch (error) {
      if (!aliveRef.current) return
      setActionError({
        message: errorText(error),
        code: isSdkError(error) ? error.code : undefined,
      })
      setSheetMode('detail')
    } finally {
      if (aliveRef.current) setPending(null)
    }
  }

  /** 「去 Gitea」：复用「我的 → 内置 Gitea」同一套 SSO 流程。 */
  async function openGitea() {
    if (openingGitea) return
    setOpeningGitea(true)
    try {
      const result = await openGiteaSso()
      if (result !== 'not-configured') return
      if (isSuperAdmin) {
        toast.error('请先完成 Gitea 配置')
        navigate('/git-config')
      } else {
        toast.error('Gitea 尚未配置，请联系管理员')
      }
    } finally {
      if (aliveRef.current) setOpeningGitea(false)
    }
  }

  /** 超时后重读一次，并重开 5 分钟窗口（重读后仍 configuring 即继续轮询）。 */
  function refresh() {
    setPollTimedOut(false)
    setConfiguringStartedAt(Date.now())
    void load()
  }

  const partial = status?.status === 'partial'
  const capability = status ? capabilityText(status) : null
  const capabilityIsWarning = status ? capabilityWarning(status) : false
  const cardClickable = online === true
  const failureText = actionError?.message ?? errorMsg?.message ?? ''
  const failureCode = actionError?.code ?? errorMsg?.code
  const clearFailure = lastAction === 'clear' || failureCode === 'gitea_device_not_cleared'
  // 重新配置失败、但设备仍 ready/partial：原有配置仍可用，详情与清除入口都保留。
  const configuredFailure = !clearFailure && status !== null && status.status !== 'not-configured'

  return (
    <section>
      <div className="rounded-2xl bg-background shadow-sm">
        <button
          type="button"
          aria-label="Gitea 身份"
          disabled={!cardClickable}
          onClick={() => {
            setSheetMode('detail')
            setSheetOpen(true)
          }}
          className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors active:bg-muted/50 disabled:cursor-default"
        >
          <GitFork size={18} className="shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="text-[15px] text-foreground">Gitea 身份</span>
              <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[13px] text-muted-foreground">
                {online !== true ? (
                  online === null ? (
                    '正在读取…'
                  ) : (
                    '电脑离线'
                  )
                ) : loadError ? (
                  '读取失败'
                ) : configuring ? (
                  <>
                    <Loader2 size={13} className="animate-spin" />
                    配置中…
                  </>
                ) : status === null ? (
                  '正在读取…'
                ) : status.status === 'not-configured' ? (
                  '未配置'
                ) : (
                  <>
                    <span
                      className={cn(
                        'h-1.5 w-1.5 rounded-full',
                        partial ? 'bg-amber-500' : 'bg-emerald-500',
                      )}
                    />
                    已连接 Gitea
                  </>
                )}
              </span>
            </div>
            {capability && !configuring && (
              <p
                className={cn(
                  'mt-0.5 text-xs leading-4',
                  capabilityIsWarning ? 'text-amber-600' : 'text-muted-foreground',
                )}
              >
                {capability}
              </p>
            )}
          </div>
          {cardClickable && (
            <ChevronRight size={18} className="shrink-0 text-muted-foreground/50" />
          )}
        </button>
      </div>

      <Drawer
        open={sheetOpen}
        onOpenChange={(open) => {
          setSheetOpen(open)
          if (!open) setSheetMode('detail')
        }}
      >
        <DrawerContent>
          {sheetMode === 'clear-confirm' ? (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>清除 Gitea 身份</DrawerTitle>
                <DrawerDescription className="mt-2 leading-6">
                  将撤销这台电脑的 Gitea 令牌，并清除本机的 git / tea 凭据。会删除所有以 beecodeai-
                  开头的 tea 登录（产品保留命名空间）。不会恢复或删除本机全局 git 身份。
                </DrawerDescription>
              </DrawerHeader>
              <div className="min-h-0 flex-1" />
              <DrawerFooter>
                <Button
                  variant="destructive"
                  size="lg"
                  disabled={pending !== null}
                  onClick={() => void clear()}
                >
                  {pending === 'clear' && <Loader2 size={16} className="mr-1.5 animate-spin" />}
                  {pending === 'clear' ? '清除中…' : '清除 Gitea 身份'}
                </Button>
                <Button
                  variant="outline"
                  size="lg"
                  disabled={pending !== null}
                  onClick={() => setSheetMode('detail')}
                >
                  取消
                </Button>
              </DrawerFooter>
            </>
          ) : configuring && pollTimedOut ? (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>Gitea 身份</DrawerTitle>
                <DrawerDescription className="mt-2 leading-6 text-amber-700">
                  ⚠ 配置超时
                </DrawerDescription>
              </DrawerHeader>
              <div className="min-h-0 flex-1 px-4 pt-3">
                <p className="text-sm leading-6 text-muted-foreground">配置超时，请刷新/重试</p>
              </div>
              <DrawerFooter>
                <Button variant="outline" size="lg" onClick={refresh}>
                  刷新
                </Button>
              </DrawerFooter>
            </>
          ) : online === false ? (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>Gitea 身份</DrawerTitle>
                <DrawerDescription className="mt-2 leading-6">电脑离线</DrawerDescription>
              </DrawerHeader>
              <div className="min-h-0 flex-1" />
            </>
          ) : online === null ? (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>Gitea 身份</DrawerTitle>
                <DrawerDescription className="mt-2 leading-6">正在读取…</DrawerDescription>
              </DrawerHeader>
              <div className="min-h-0 flex-1" />
            </>
          ) : configuring ? (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>Gitea 身份</DrawerTitle>
                <DrawerDescription className="mt-2 flex items-center gap-2 leading-6 text-foreground">
                  <Loader2 size={15} className="animate-spin" />
                  正在配置…
                </DrawerDescription>
              </DrawerHeader>
              <div className="min-h-0 flex-1 px-4 pt-3">
                {status?.step && (
                  <p className="text-sm leading-6 text-muted-foreground">{stepText(status.step)}</p>
                )}
              </div>
            </>
          ) : loadError ? (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>Gitea 身份</DrawerTitle>
                <DrawerDescription className="mt-2 leading-6">读取失败</DrawerDescription>
              </DrawerHeader>
              <div className="min-h-0 flex-1 space-y-3 px-4 pt-3">
                <p className="text-sm leading-6 text-destructive">{loadError}</p>
              </div>
              <DrawerFooter>
                <Button variant="outline" size="lg" disabled={loading} onClick={() => void load()}>
                  {loading ? '重试中…' : '重试'}
                </Button>
              </DrawerFooter>
            </>
          ) : actionError !== null || errorMsg !== undefined ? (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>Gitea 身份</DrawerTitle>
                <DrawerDescription className="mt-2 leading-6 text-amber-700">
                  ⚠ {clearFailure ? '清除失败' : configuredFailure ? '重新配置失败' : '配置失败'}
                </DrawerDescription>
              </DrawerHeader>
              <div className="min-h-0 flex-1 space-y-3 overflow-auto px-4 pt-3">
                <p className="text-sm leading-6 text-destructive">{failureText}</p>
                {configuredFailure && status !== null && (
                  <>
                    <p className="text-xs leading-5 text-muted-foreground">原有配置仍可用。</p>
                    <DetailRows status={status} ownerDisplayName={ownerDisplayName} />
                  </>
                )}
              </div>
              <DrawerFooter>
                {failureCode === 'gitea_user_not_found' ? (
                  isOwner ? (
                    <Button
                      variant="primary"
                      size="lg"
                      disabled={openingGitea}
                      onClick={() => void openGitea()}
                    >
                      {openingGitea ? '正在打开…' : '去 Gitea'}
                    </Button>
                  ) : null
                ) : failureCode !== undefined && GIT_CONFIG_ERROR_CODES.has(failureCode) ? (
                  isSuperAdmin ? (
                    <Button variant="primary" size="lg" onClick={() => navigate('/git-config')}>
                      去 Git 配置
                    </Button>
                  ) : (
                    <p className="text-center text-xs leading-5 text-muted-foreground">
                      Gitea 尚未配置，请联系管理员
                    </p>
                  )
                ) : clearFailure ? (
                  <Button
                    variant="primary"
                    size="lg"
                    disabled={pending !== null}
                    onClick={() => void clear()}
                  >
                    {pending === 'clear' && <Loader2 size={16} className="mr-1.5 animate-spin" />}
                    重试清除
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="lg"
                    disabled={pending !== null}
                    onClick={() => void configure()}
                  >
                    重试配置
                  </Button>
                )}
                {configuredFailure && (
                  <Button
                    variant="outline"
                    size="lg"
                    className="bg-background text-destructive"
                    disabled={pending !== null}
                    onClick={() => setSheetMode('clear-confirm')}
                  >
                    清除 Gitea 身份
                  </Button>
                )}
              </DrawerFooter>
            </>
          ) : status === null ? (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>Gitea 身份</DrawerTitle>
                <DrawerDescription className="mt-2 leading-6">正在读取…</DrawerDescription>
              </DrawerHeader>
              <div className="min-h-0 flex-1" />
            </>
          ) : status.status === 'not-configured' ? (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>Gitea 身份</DrawerTitle>
                <DrawerDescription className="mt-2 leading-6">尚未配置</DrawerDescription>
              </DrawerHeader>
              <div className="min-h-0 flex-1 space-y-3 px-4 pt-3">
                <p className="text-sm leading-6 text-muted-foreground">
                  配置后可以用 Gitea 推代码、开 PR。仅在未设置时补齐 git
                  提交身份，不会覆盖已配置的值。
                </p>
                <MessageList messages={visiblePreConfigureMessages} />
              </div>
              <DrawerFooter>
                <Button
                  variant="primary"
                  size="lg"
                  disabled={pending !== null}
                  onClick={() => void configure()}
                >
                  配置 Gitea 身份
                </Button>
              </DrawerFooter>
            </>
          ) : (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>Gitea 身份</DrawerTitle>
                <DrawerDescription className="mt-2 flex items-center gap-2 leading-6 text-foreground">
                  <span
                    className={cn(
                      'h-2 w-2 rounded-full',
                      partial ? 'bg-amber-500' : 'bg-emerald-500',
                    )}
                  />
                  已连接 Gitea
                </DrawerDescription>
              </DrawerHeader>
              <div className="min-h-0 flex-1 space-y-3 overflow-auto px-4 pt-3">
                <DetailRows status={status} ownerDisplayName={ownerDisplayName} />
                <MessageList messages={nonErrorMessages} />
              </div>
              <DrawerFooter>
                <Button
                  variant="primary"
                  size="lg"
                  disabled={pending !== null}
                  onClick={() => void configure()}
                >
                  重新配置
                </Button>
                <Button
                  variant="outline"
                  size="lg"
                  className="bg-background text-destructive"
                  disabled={pending !== null}
                  onClick={() => setSheetMode('clear-confirm')}
                >
                  清除 Gitea 身份
                </Button>
              </DrawerFooter>
            </>
          )}
        </DrawerContent>
      </Drawer>
    </section>
  )
}
