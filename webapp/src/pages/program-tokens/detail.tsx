import { BookOpen, Check, Copy, ExternalLink, Loader2, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  FormCard,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { errorText } from '@/lib/sdk'
import type { ProgramTokenSummary } from '@/lib/sdk/modules/program-token.js'
import { getClient } from '@/services/agent-client'
import { openLink } from '@/utils/open-link'
import { formatDateTime } from '@/utils/time-format'
import { lastUsedLabel } from './relative-time'

function requireClient() {
  const client = getClient()
  if (!client) throw new Error('客户端尚未初始化')
  return client
}

const DOCS_URL = 'https://code.ezboti.com/docs/'

function maskToken(id: number): string {
  // 设计稿是一行短掩码；不按真实长度铺满，避免窄屏换行。
  return `bcpt.${id}.${'•'.repeat(12)}`
}

export function ProgramTokenDetail() {
  const { id } = useParams()
  const tokenId = Number(id)
  const navigate = useNavigate()
  const location = useLocation()
  // 刚创建时把明文放在路由 state 里：只在这一次展示，刷新后走「查看令牌」。
  const createdToken = (location.state as { token?: string } | null)?.token
  const { copy, copied } = useClipboard()
  const [summary, setSummary] = useState<ProgramTokenSummary | null>(null)
  const [token, setToken] = useState<string | null>(createdToken ?? null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [revealing, setRevealing] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [revoking, setRevoking] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const items = await requireClient().programToken.list()
      const found = items.find((item) => item.id === tokenId) ?? null
      setSummary(found)
      if (!found) setLoadError('程序令牌不存在或已撤销')
    } catch (error) {
      setLoadError(errorText(error))
    } finally {
      setLoading(false)
    }
  }, [tokenId])

  useEffect(() => {
    void load()
  }, [load])

  const reveal = async () => {
    if (revealing) return
    setRevealing(true)
    try {
      const revealed = await requireClient().programToken.reveal({ id: tokenId })
      setToken(revealed.token)
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setRevealing(false)
    }
  }

  const revoke = async () => {
    if (revoking) return
    setRevoking(true)
    try {
      await requireClient().programToken.revoke({ id: tokenId })
      setConfirmOpen(false)
      navigate('/program-tokens', { replace: true })
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setRevoking(false)
    }
  }

  return (
    <PageLayout className="bg-muted">
      <PageHeader title="程序令牌" backButton="/program-tokens" backButtonReplace />
      <main className="flex-1 overflow-auto pb-6">
        {loading && (
          <div className="flex items-center justify-center gap-2 p-10 text-sm text-muted-foreground">
            <Loader2 size={16} className="animate-spin" />
            加载中…
          </div>
        )}

        {!loading && loadError !== null && (
          <div className="p-4">
            <div className="rounded-xl bg-background p-4 text-sm text-destructive">
              <p>{loadError}</p>
              <Button variant="outline" size="sm" className="mt-3" onClick={() => void load()}>
                重试
              </Button>
            </div>
          </div>
        )}

        {!loading && loadError === null && summary !== null && (
          <>
            <div className="px-4 pt-4">
              <h2 className="text-[22px] font-semibold leading-8 text-foreground">
                {summary.name}
              </h2>
              <p className="mt-1 text-[13px] text-muted-foreground">
                创建于 {formatDateTime(summary.createdAt)}
                {` · ${lastUsedLabel(summary.lastUsedAt)}`}
              </p>
            </div>

            <FormCard className="mt-4">
              <div className="px-4 py-4">
                <div className="selectable-text break-all rounded-lg border border-border bg-muted/30 px-3 py-2.5 font-mono text-[13px] leading-6 text-foreground">
                  {token ?? maskToken(tokenId)}
                </div>
                <div className="mt-3 flex gap-2">
                  {token === null ? (
                    <Button
                      variant="outline"
                      size="lg"
                      className="flex-1"
                      disabled={revealing}
                      onClick={() => void reveal()}
                    >
                      {revealing ? '解密中…' : '查看令牌'}
                    </Button>
                  ) : (
                    <Button
                      variant="outline"
                      size="lg"
                      className="flex-1"
                      onClick={() => void copy(token)}
                    >
                      {copied ? (
                        <Check size={16} className="mr-1.5" />
                      ) : (
                        <Copy size={16} className="mr-1.5" />
                      )}
                      {copied ? '已复制' : '复制令牌'}
                    </Button>
                  )}
                </div>
              </div>
            </FormCard>

            <FormCard className="mt-4">
              <button
                type="button"
                className="flex w-full items-center gap-3 px-4 py-3.5 text-left active:bg-muted/60"
                onClick={() => void openLink(DOCS_URL)}
              >
                <BookOpen size={20} className="shrink-0 text-muted-foreground" />
                <span className="text-[17px] text-foreground">查看文档</span>
                <ExternalLink size={16} className="ml-auto shrink-0 text-muted-foreground" />
              </button>
            </FormCard>

            <div className="mt-6 px-4">
              <Button
                variant="outline"
                size="lg"
                className="w-full border-destructive/40 text-destructive"
                onClick={() => setConfirmOpen(true)}
              >
                <Trash2 size={16} className="mr-1.5" />
                删除程序令牌
              </Button>
            </div>
          </>
        )}
      </main>

      <Drawer open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>删除程序令牌？</DrawerTitle>
            <DrawerDescription>
              使用这个令牌的程序会被立即拒绝；已经写入的任务和评论不受影响。
            </DrawerDescription>
          </DrawerHeader>
          <DrawerFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)}>
              取消
            </Button>
            <Button
              variant="outline"
              className="border-destructive/40 text-destructive"
              disabled={revoking}
              onClick={() => void revoke()}
            >
              {revoking ? '删除中…' : '删除程序令牌'}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </PageLayout>
  )
}
