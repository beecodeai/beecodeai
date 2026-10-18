/**
 * 电脑详情 — Gitea 身份区块
 *
 * 展示本机 Gitea 凭据是否就位，并让设备 owner / 超管配置或清除：
 * - 「配置 Gitea 身份」：Server 为设备 owner 代建 Gitea 令牌并下发本机（含 tea 安装、git 身份）；
 * - 「清除 Gitea 身份」：撤销令牌并清除本机 .netrc / tea 登录（含所有 beecodeai- 前缀 login）。
 *
 * 展示口径：
 * - 事实分开展示：git 身份是否与电脑所有者一致、tea 登录是否已写入；未就绪标黄，不靠 warnings 兜底。
 * - warnings[] 是服务端 / daemon 给出的唯一失败原因，原文直出，不重拼、不归并文案。
 * - 未配置时不展示 warnings（配置前 git 身份不一致是正常前置态，不是告警）。
 * - 状态读取失败（重试 = 重读状态）与动作失败（重试 = 再点该动作）分区；动作结果
 *   （清除结果 / warnings / 动作错误）不受 online / 读取失败分支影响，避免清除结果被顶掉。
 */
import { Loader2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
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
import type { GiteaDeviceStatus } from '@/lib/schemas/gitea-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { openGiteaSso } from '@/utils/open-gitea-sso'

interface GiteaSectionProps {
  computerId: number
  ownerUserId: number | null
  myUserId: number | null
  isSuperAdmin: boolean
  /** null = 电脑状态未知（还在读取）；false = 已确认离线。 */
  online: boolean | null
}

interface ClearResult {
  tokenRevoked: boolean
  deviceCleared: boolean
}

function WarningList({ warnings }: { warnings: string[] }) {
  const unique = [...new Set(warnings)]
  if (unique.length === 0) return null
  return (
    <div className="space-y-1">
      {unique.map((warning) => (
        <p key={warning} className="text-xs leading-5 text-amber-700">
          ⚠ {warning}
        </p>
      ))}
    </div>
  )
}

export function GiteaSection({
  computerId,
  ownerUserId,
  myUserId,
  isSuperAdmin,
  online,
}: GiteaSectionProps) {
  const navigate = useNavigate()
  const [status, setStatus] = useState<GiteaDeviceStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<{ message: string; code?: string } | null>(null)
  const [notice, setNotice] = useState<string[]>([])
  const [clearResult, setClearResult] = useState<ClearResult | null>(null)
  const [configuring, setConfiguring] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [openingGitea, setOpeningGitea] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)

  const isOwner = myUserId !== null && ownerUserId !== null && myUserId === ownerUserId
  const isBusy = configuring || clearing

  const load = useCallback(async () => {
    if (online !== true) return
    setLoading(true)
    setLoadError(null)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接服务器')
      setStatus(await client.computer.giteaStatus({ computerId }))
    } catch (error) {
      setLoadError(errorText(error))
    } finally {
      setLoading(false)
    }
  }, [computerId, online])

  useEffect(() => {
    if (online !== true) {
      setStatus(null)
      setLoadError(null)
      setLoading(false)
      return
    }
    void load()
  }, [online, load])

  async function configure() {
    if (isBusy) return
    setConfiguring(true)
    setActionError(null)
    setNotice([])
    setClearResult(null)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接服务器')
      const result = await client.computer.giteaConfigure({ computerId })
      setNotice(result.warnings)
      await load()
    } catch (error) {
      setActionError({
        message: errorText(error),
        code: isSdkError(error) ? error.code : undefined,
      })
    } finally {
      setConfiguring(false)
    }
  }

  async function clear() {
    if (isBusy) return
    setClearing(true)
    setActionError(null)
    setNotice([])
    setClearResult(null)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接服务器')
      const result = await client.computer.giteaClear({ computerId })
      setClearResult({ tokenRevoked: result.tokenRevoked, deviceCleared: result.deviceCleared })
      setNotice(result.warnings)
      setConfirmOpen(false)
      await load()
    } catch (error) {
      // 失败要可见：关掉 Drawer，否则行内错误被遮住，用户会以为没生效而反复点。
      setConfirmOpen(false)
      setActionError({
        message: errorText(error),
        code: isSdkError(error) ? error.code : undefined,
      })
    } finally {
      setClearing(false)
    }
  }

  /** 「去 Gitea」：复用「我的 → Gitea」同一套 SSO 流程。 */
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
      setOpeningGitea(false)
    }
  }

  const configured = status?.configured === true
  // 首帧（online=true、status 与 loadError 都还没有）也算「正在读取」，避免闪「未配置」并让按钮提前可点。
  const statusLoading = online === true && status === null && loadError === null
  const canAct = online === true && status !== null && loadError === null
  const actionMessage = actionError
    ? actionError.code === 'gitea_not_configured' && !isSuperAdmin
      ? 'Gitea 尚未配置，请联系管理员'
      : actionError.message
    : null

  return (
    <section>
      <div className="rounded-2xl bg-background shadow-sm">
        <div className="flex items-center justify-between px-4 py-3">
          <h2 className="text-sm font-medium text-muted-foreground">Gitea 身份</h2>
        </div>
        <div className="space-y-2 px-4 pb-4">
          {/* 状态区：只受 online / 读取态影响 */}
          {online !== true ? (
            <p className="text-sm text-muted-foreground">
              {online === null ? '正在读取…' : '电脑离线'}
            </p>
          ) : loadError ? (
            <>
              <p className="text-sm text-destructive">{loadError}</p>
              <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
                重试
              </Button>
            </>
          ) : statusLoading ? (
            <p className="text-sm text-muted-foreground">正在读取…</p>
          ) : (
            <>
              <p className="text-[15px] text-foreground">
                {configured ? `已配置：${status?.username ?? ''}` : '未配置'}
              </p>
              {configured && (
                <p className="text-xs">
                  <span
                    className={
                      status?.gitIdentityConfigured ? 'text-muted-foreground' : 'text-amber-600'
                    }
                  >
                    git 身份{' '}
                    {status?.gitIdentityConfigured ? '与电脑所有者一致' : '与电脑所有者不一致'}
                  </span>
                  <span className="text-muted-foreground"> · </span>
                  <span
                    className={
                      status?.teaLoginConfigured ? 'text-muted-foreground' : 'text-amber-600'
                    }
                  >
                    tea 登录 {status?.teaLoginConfigured ? '已配置' : '未配置'}
                  </span>
                </p>
              )}
              {configured && <WarningList warnings={status?.warnings ?? []} />}
              <p className="text-xs leading-5 text-muted-foreground">
                配置会覆盖本机全局 git 身份，清除时不会恢复原值
              </p>
            </>
          )}

          {/* 动作结果区：不受状态读取分支影响，清除结果 / warnings / 失败原因必须始终可见 */}
          {actionMessage && (
            <div className="space-y-1.5">
              <p className="text-xs leading-5 text-destructive">{actionMessage}</p>
              {actionError?.code === 'gitea_not_configured' && isSuperAdmin && (
                <Button variant="outline" size="sm" onClick={() => navigate('/git-config')}>
                  去 Git 配置
                </Button>
              )}
              {actionError?.code === 'gitea_user_not_found' && isOwner && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={openingGitea}
                  onClick={() => void openGitea()}
                >
                  {openingGitea ? '正在打开…' : '去 Gitea'}
                </Button>
              )}
            </div>
          )}
          <WarningList
            warnings={
              configured && status ? notice.filter((w) => !status.warnings.includes(w)) : notice
            }
          />
          {clearResult && (
            <p
              className={
                clearResult.deviceCleared
                  ? 'text-xs text-muted-foreground'
                  : 'text-xs text-amber-700'
              }
            >
              {clearResult.tokenRevoked ? '令牌已撤销' : '令牌未撤销'}
              <span className="text-muted-foreground"> · </span>
              {clearResult.deviceCleared ? '本机凭据已清除' : '本机凭据未清干净'}
            </p>
          )}

          {/* 动作区 */}
          {(canAct || clearResult) && (
            <div className="flex flex-wrap gap-2 pt-1">
              {canAct && (
                <Button
                  variant={configured ? 'outline' : 'primary'}
                  size="sm"
                  disabled={isBusy}
                  onClick={() => void configure()}
                >
                  {configuring ? (
                    <>
                      <Loader2 size={14} className="mr-1.5 animate-spin" />
                      配置中…
                    </>
                  ) : configured ? (
                    '重新配置'
                  ) : (
                    '配置 Gitea 身份'
                  )}
                </Button>
              )}
              {canAct && configured && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isBusy}
                  onClick={() => setConfirmOpen(true)}
                >
                  清除 Gitea 身份
                </Button>
              )}
              {clearResult && !clearResult.deviceCleared && (
                <Button variant="outline" size="sm" disabled={isBusy} onClick={() => void clear()}>
                  {clearing ? '清除中…' : '重试清除'}
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
      <Drawer open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>清除 Gitea 身份</DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              将撤销这台电脑的 Gitea 令牌，并清除本机的 git / tea 凭据。会删除所有以 beecodeai-
              开头的 tea 登录（产品保留命名空间）。不会恢复本机全局 git 身份。
            </DrawerDescription>
          </DrawerHeader>
          <DrawerFooter>
            <Button
              variant="destructive"
              size="lg"
              disabled={clearing}
              onClick={() => void clear()}
            >
              {clearing && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              {clearing ? '清除中…' : '清除 Gitea 身份'}
            </Button>
            <Button
              variant="outline"
              size="lg"
              disabled={clearing}
              onClick={() => setConfirmOpen(false)}
            >
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </section>
  )
}
