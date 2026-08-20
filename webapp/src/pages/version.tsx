import { useEffect } from 'react'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { buildId } from '@/lib/build-id'

export function VersionPage() {
  const { serverBuild, refreshServerInfo } = useAppRuntime()

  useEffect(() => {
    void refreshServerInfo()
  }, [refreshServerInfo])

  const serverText =
    serverBuild.state === 'loading'
      ? '正在读取…'
      : serverBuild.state === 'unavailable'
        ? '不可用'
        : (serverBuild.buildId ?? '开发构建')

  return (
    <PageLayout className="bg-muted/30">
      <PageHeader title="版本信息" backButton="/home?tab=profile" backButtonReplace />
      <div
        className="flex-1 overflow-auto px-4 py-4"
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
