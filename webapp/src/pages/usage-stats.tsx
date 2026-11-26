import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { PermissionDeniedPage } from '@/components/permission-denied-page'
import { Button } from '@/components/ui'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import { errorText } from '@/lib/sdk'
import type { UsageStatsView } from '@/lib/sdk/modules/usage-stats'
import { getClient } from '@/services/agent-client'

/**
 * 运行统计：先解释同步什么、用来做什么，开关收在底部按钮里，避免在页面上直接误触。
 * 只有超级管理员可进；写入通过 serverConfig/update（group=usage），服务器同事务记审计。
 */
export function UsageStatsPage() {
  const runtime = useAppRuntime()
  const isSuperAdmin = runtime.user?.isSuperAdmin === true
  const [settings, setSettings] = useState<UsageStatsView | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!isSuperAdmin) return
    const client = getClient()
    if (!client) return
    let cancelled = false
    void client.usageStats
      .get()
      .then((value) => {
        if (!cancelled) setSettings(value)
      })
      .catch((cause: unknown) => {
        if (!cancelled) setLoadError(errorText(cause))
      })
    return () => {
      cancelled = true
    }
  }, [isSuperAdmin])

  if (!isSuperAdmin)
    return <PermissionDeniedPage title="运行统计" hint="运行统计仅超级管理员可用" />

  const enabled = settings?.enabled !== false
  const nextEnabled = !enabled
  const actionLabel = enabled ? '关闭运行统计' : '开启运行统计'
  const sourceSuffix = settings?.source === 'environment' ? '（服务器配置）' : ''
  const statusText =
    settings === null ? '正在读取…' : `${enabled ? '已开启' : '已关闭'}${sourceSuffix}`

  async function apply() {
    if (saving || settings === null) return
    const client = getClient()
    if (!client) return
    setSaving(true)
    setSaveError(null)
    try {
      const value = await client.usageStats.setEnabled(nextEnabled)
      setSettings(value)
      setOpen(false)
      toast.success(nextEnabled ? '已开启运行统计' : '已关闭运行统计')
    } catch (cause) {
      setSaveError(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <PageLayout className="bg-muted">
      <PageHeader title="运行统计" backButton="/admin" />
      <main
        className="flex-1 overflow-auto px-4 py-4"
        style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
      >
        <div className="mx-auto w-full max-w-3xl space-y-3">
          <section className="rounded-lg bg-background px-4 py-4" aria-label="说明">
            <p className="text-[15px] leading-7 text-muted-foreground">
              服务器每天同步一次运行状态，用来发现安装或使用中的问题，也让服务器拿到最新的编程引擎清单、兼容范围和接入器下载地址。
            </p>
          </section>

          <section className="rounded-lg bg-background px-4 py-4" aria-labelledby="sync-info-label">
            <h2 id="sync-info-label" className="text-sm text-muted-foreground">
              同步的信息
            </h2>
            <ul className="mt-2 space-y-1.5 text-[15px] leading-6 text-foreground">
              <li>安装标识、版本号和初始化阶段</li>
              <li>初始化未完成时的原因（电脑离线、编程引擎不可用、模型配置失败、首个任务失败）</li>
              <li>电脑、在线电脑、任务、用户和代码库的数量</li>
              <li>最近任务时间、使用的编程引擎</li>
              <li>请求时间、IP 地址、浏览器或客户端的类型、来源页面</li>
            </ul>
            <p className="mt-3 text-xs leading-5 text-muted-foreground">
              你的任务内容、对话、代码和文件保存在你自己的服务器上，不会发送给我们。
            </p>
          </section>

          <section className="rounded-lg bg-background px-4 py-4" aria-labelledby="purpose-label">
            <h2 id="purpose-label" className="text-sm text-muted-foreground">
              用来做什么
            </h2>
            <ul className="mt-2 space-y-2 text-[15px] leading-6 text-foreground">
              <li>
                <span className="font-medium">定位问题</span>
                ：电脑离线、编程引擎不可用、模型配置失败，都能给出对应的处理建议。
              </li>
              <li>
                <span className="font-medium">下发配置</span>
                ：添加电脑、更新编程引擎时，自动使用云端最新的清单和地址。
              </li>
              <li>
                <span className="font-medium">改进产品</span>
                ：了解安装和初始化最容易出问题的环节。
              </li>
            </ul>
          </section>

          {loadError ? (
            <p role="alert" className="text-sm text-destructive">
              读取设置失败：{loadError}
            </p>
          ) : null}

          <div className="pt-3">
            <p className="mb-2.5 text-[13px] text-muted-foreground">
              当前状态：
              <span className="font-medium text-foreground">{statusText}</span>
            </p>
            <Button
              variant="outline"
              className="w-full"
              disabled={settings === null}
              onClick={() => {
                setSaveError(null)
                setOpen(true)
              }}
            >
              {actionLabel}
            </Button>
            {saveError ? (
              <p role="alert" className="mt-2 text-sm text-destructive">
                {saveError}
              </p>
            ) : null}
          </div>
        </div>
      </main>

      <Drawer open={open} onOpenChange={setOpen}>
        <DrawerContent aria-describedby="usage-stats-sheet-desc">
          <DrawerHeader className="pb-2">
            <DrawerTitle className="text-center">
              {enabled ? '关闭运行统计？' : '开启运行统计？'}
            </DrawerTitle>
            <DrawerDescription id="usage-stats-sheet-desc" className="mt-2 text-center leading-6">
              {enabled
                ? '关闭后，服务器不再获取云端下发的编程引擎清单、兼容范围和接入器下载地址；已安装的引擎可以继续使用。'
                : '开启后，服务器每天同步运行状态，用于定位问题，并获取最新的引擎清单、兼容范围和接入器下载地址。'}
            </DrawerDescription>
          </DrawerHeader>
          <div className="flex flex-col gap-2.5 px-4 pb-6 pt-4">
            <Button
              variant="primary"
              className="w-full"
              disabled={saving}
              onClick={() => void apply()}
            >
              {saving ? '保存中…' : actionLabel}
            </Button>
            <Button
              variant="outline"
              className="w-full"
              disabled={saving}
              onClick={() => setOpen(false)}
            >
              取消
            </Button>
          </div>
        </DrawerContent>
      </Drawer>
    </PageLayout>
  )
}
