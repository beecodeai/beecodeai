import { ChevronRight, Copy } from 'lucide-react'
import { useEffect } from 'react'
import { Link } from 'react-router'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { buildId } from '@/lib/build-id'
import { getServerUrl } from '@/services/agent-client'

export function AboutPage() {
  const { serverBuild, refreshServerInfo } = useAppRuntime()
  const { copy } = useClipboard()

  useEffect(() => {
    void refreshServerInfo()
  }, [refreshServerInfo])

  const serverText =
    serverBuild.state === 'loading'
      ? '正在读取…'
      : serverBuild.state === 'unavailable'
        ? '不可用'
        : (serverBuild.buildId ?? '开发构建')

  const downloadBase = (getServerUrl() ?? '').replace(/\/+$/, '')
  const artifactBuildId = serverBuild.state === 'ready' ? serverBuild.buildId : undefined
  const apkUrl = artifactBuildId
    ? `${downloadBase}/dl/${artifactBuildId}/BeeCodeAI-prod-${artifactBuildId}.apk`
    : null
  const setupExeUrl = artifactBuildId
    ? `${downloadBase}/dl/${artifactBuildId}/BeeCodeAI-Setup.exe`
    : null

  return (
    <PageLayout className="bg-muted/30">
      <PageHeader title="关于" backButton="/home?tab=profile" backButtonReplace />
      <div
        className="flex-1 overflow-auto space-y-4 px-4 py-4"
        style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
      >
        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-background">
          <BuildRow label="Web/APP" value={buildId ?? '开发构建'} />
          <BuildRow
            label="Server"
            value={serverText}
            state={serverBuild.state === 'ready' ? 'neutral' : serverBuild.state}
          />
        </ul>

        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-background">
          <li>
            <Link to="/diagnostics" className="flex items-center justify-between gap-4 px-4 py-4">
              <span className="text-[17px] text-foreground">诊断日志</span>
              <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
            </Link>
          </li>
        </ul>

        <div className="space-y-2">
          <h2 className="px-1 text-sm text-muted-foreground">下载</h2>
          {apkUrl && setupExeUrl ? (
            <ul className="divide-y divide-border overflow-hidden rounded-lg bg-background">
              <DownloadRow
                label="安卓 App"
                note="当前为 debug 签名"
                url={apkUrl}
                onCopy={() => void copy(apkUrl)}
              />
              <DownloadRow
                label="Windows 安装程序"
                url={setupExeUrl}
                onCopy={() => void copy(setupExeUrl)}
              />
            </ul>
          ) : (
            <p className="rounded-lg bg-background px-4 py-3 text-sm text-muted-foreground">
              暂无可下载的安装包
            </p>
          )}
        </div>
      </div>
    </PageLayout>
  )
}

interface BuildRowProps {
  label: string
  value: string
  state?: 'neutral' | 'loading' | 'unavailable'
}

function BuildRow({ label, value, state = 'neutral' }: BuildRowProps) {
  const valueColor =
    state === 'unavailable'
      ? 'text-destructive'
      : state === 'loading'
        ? 'text-muted-foreground'
        : 'text-foreground'

  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-4 px-4 py-4">
      <span className="text-[17px] text-foreground">{label}</span>
      <span className={`min-w-0 break-all text-right font-mono text-sm leading-6 ${valueColor}`}>
        {value}
      </span>
    </li>
  )
}

function DownloadRow({
  label,
  note,
  url,
  onCopy,
}: {
  label: string
  note?: string
  url: string
  onCopy(): void
}) {
  return (
    <li className="flex items-center gap-3 px-4 py-3.5">
      <div className="min-w-0 flex-1">
        <a className="text-[17px] text-primary underline" href={url} download>
          {label}
        </a>
        {note && <p className="mt-0.5 text-xs text-muted-foreground">{note}</p>}
      </div>
      <Button variant="ghost" size="sm" aria-label={`复制${label}下载链接`} onClick={onCopy}>
        <Copy size={14} className="mr-1" />
        复制
      </Button>
    </li>
  )
}
