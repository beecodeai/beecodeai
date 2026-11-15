/**
 * 电脑详情 — SSH 公钥（「Git」卡的一行 + Drawer）
 *
 * 只回答「这台电脑有没有可用的 SSH 公钥」：有就展示并可复制，没有就给一个显式的
 * 生成按钮。密钥只存在本机（~/.ssh/id_ed25519），Server 只转发状态，不保存私钥。
 */
import { ChevronRight, KeyRound, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import type { GitKeyStatus } from '@/lib/schemas/git-key-api'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'

interface SshKeyRowProps {
  computerId: number
  /** null = 电脑状态未知（还在读取）；false = 已确认离线。 */
  online: boolean | null
}

export function SshKeyRow({ computerId, online }: SshKeyRowProps) {
  const [status, setStatus] = useState<GitKeyStatus | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [sheetOpen, setSheetOpen] = useState(false)
  const aliveRef = useRef(true)
  const { copy, copied } = useClipboard()

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const load = useCallback(async () => {
    if (online !== true) return
    setLoadError(null)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接服务器')
      const next = await client.computer.gitKeyStatus({ computerId })
      if (aliveRef.current) setStatus(next)
    } catch (error) {
      if (aliveRef.current) setLoadError(errorText(error))
    }
  }, [computerId, online])

  useEffect(() => {
    if (online !== true) {
      setLoadError(null)
      return
    }
    void load()
  }, [online, load])

  async function generate() {
    if (busy) return
    setBusy(true)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接服务器')
      const next = await client.computer.gitKeyGenerate({ computerId })
      if (!aliveRef.current) return
      setStatus(next)
      toast.success('已生成 SSH 公钥')
    } catch (error) {
      if (aliveRef.current) toast.error(errorText(error))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  const clickable = online === true
  const hasKey = status?.exists === true && Boolean(status.publicKey)
  // 有私钥但读不到公钥（常见是有口令）：既不能展示也不能重生成，必须说清而不是报「未生成」。
  const unreadable = status?.exists === true && !status.publicKey

  return (
    <>
      <button
        type="button"
        aria-label="SSH 公钥"
        disabled={!clickable}
        onClick={() => setSheetOpen(true)}
        className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors active:bg-muted/50 disabled:cursor-default"
      >
        <KeyRound size={18} className="shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-[15px] text-foreground">SSH 公钥</span>
            <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[13px] text-muted-foreground">
              {online !== true ? (
                online === null ? (
                  '正在读取…'
                ) : (
                  '电脑离线'
                )
              ) : loadError ? (
                '读取失败'
              ) : status === null ? (
                '正在读取…'
              ) : hasKey ? (
                <>
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  已生成
                </>
              ) : unreadable ? (
                '无法读取'
              ) : (
                '未生成'
              )}
            </span>
          </div>
        </div>
        {clickable && <ChevronRight size={18} className="shrink-0 text-muted-foreground/50" />}
      </button>

      <Drawer open={sheetOpen} onOpenChange={setSheetOpen}>
        <DrawerContent>
          {online !== true ? (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>SSH 公钥</DrawerTitle>
              </DrawerHeader>
              <div className="min-h-0 flex-1 px-4 pt-3">
                <p className="text-sm leading-6 text-muted-foreground">
                  {online === null ? '正在读取…' : '电脑离线'}
                </p>
              </div>
            </>
          ) : loadError ? (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>SSH 公钥</DrawerTitle>
              </DrawerHeader>
              <div className="min-h-0 flex-1 space-y-3 px-4 pt-3">
                <p className="text-sm leading-6 text-destructive">{loadError}</p>
              </div>
              <DrawerFooter>
                <Button variant="outline" size="lg" onClick={() => void load()}>
                  重试
                </Button>
              </DrawerFooter>
            </>
          ) : unreadable ? (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>SSH 公钥</DrawerTitle>
              </DrawerHeader>
              <div className="min-h-0 flex-1 space-y-3 px-4 pt-3">
                <p className="text-sm leading-6 text-muted-foreground">
                  这台电脑已有一把 SSH 密钥，但后台读不到它的公钥，常见原因是密钥设置了口令。
                  这把密钥不能用于自动拉取代码。
                </p>
                <p className="text-xs leading-5 text-muted-foreground">
                  重新生成会先把旧密钥备份成 id_ed25519.bak-&lt;时间&gt;；如果旧密钥设置了口令，
                  这次操作会失败且不改动任何文件。
                </p>
              </div>
              <DrawerFooter>
                <Button variant="primary" size="lg" disabled={busy} onClick={() => void generate()}>
                  {busy && <Loader2 size={16} className="mr-1.5 animate-spin" />}
                  {busy ? '生成中…' : '重新生成密钥'}
                </Button>
              </DrawerFooter>
            </>
          ) : hasKey ? (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>SSH 公钥</DrawerTitle>
              </DrawerHeader>
              <div className="min-h-0 flex-1 space-y-3 overflow-auto px-4 pt-3">
                <p className="text-sm leading-6 text-muted-foreground">
                  这台电脑用一把 SSH 密钥访问 git@ 开头的私有仓库；私钥只保存在本机。
                </p>
                <pre className="overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-[11px] leading-5 break-all whitespace-pre-wrap text-foreground">
                  {status.publicKey}
                </pre>
                {status.fingerprint && (
                  <div className="space-y-0.5">
                    <p className="text-xs text-muted-foreground">指纹</p>
                    <p className="font-mono text-[11px] leading-5 break-all">
                      {status.fingerprint}
                    </p>
                  </div>
                )}
                <p className="text-sm leading-6 text-muted-foreground">
                  把这把公钥添加到 GitHub / GitLab 的 SSH keys，或仓库的 Deploy Key（只读 Deploy Key
                  只能拉取）。
                </p>
              </div>
              <DrawerFooter>
                <Button
                  variant="primary"
                  size="lg"
                  onClick={() => void copy(status.publicKey ?? '')}
                >
                  {copied ? '已复制' : '复制公钥'}
                </Button>
              </DrawerFooter>
            </>
          ) : (
            <>
              <DrawerHeader className="text-left">
                <DrawerTitle>SSH 公钥</DrawerTitle>
              </DrawerHeader>
              <div className="min-h-0 flex-1 space-y-3 px-4 pt-3">
                <p className="text-sm leading-6 text-muted-foreground">
                  这台电脑还没有 SSH 公钥。生成后私钥只保存在本机，公钥由你添加到 Git 平台。
                </p>
              </div>
              <DrawerFooter>
                <Button variant="primary" size="lg" disabled={busy} onClick={() => void generate()}>
                  {busy && <Loader2 size={16} className="mr-1.5 animate-spin" />}
                  {busy ? '生成中…' : '生成公钥'}
                </Button>
              </DrawerFooter>
            </>
          )}
        </DrawerContent>
      </Drawer>
    </>
  )
}

/** 「Git」卡：SSH 公钥与 Gitea 身份两行，各自独立状态，共用一张卡。 */
export function GitSection({
  computerId,
  online,
  children,
}: {
  computerId: number
  online: boolean | null
  /** Gitea 那一行（原 GiteaSection，embedded 模式）；未启用时不传。 */
  children?: React.ReactNode
}) {
  return (
    <section className="rounded-2xl bg-background shadow-sm">
      <SshKeyRow computerId={computerId} online={online} />
      {children ? <div className="border-t border-border">{children}</div> : null}
    </section>
  )
}
