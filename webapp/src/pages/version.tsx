import { useEffect, useState } from 'react'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { buildId } from '@/lib/build-id'
import { getClient, initClient } from '@/services/agent-client'
import { getServerUrl } from '@/services/server-url'

type ServerBuild = { state: 'loading' | 'unavailable' | 'ready'; buildId?: string }

export function VersionPage() {
  const [serverBuild, setServerBuild] = useState<ServerBuild>({ state: 'loading' })

  useEffect(() => {
    let active = true
    let client = getClient()
    const serverUrl = getServerUrl()
    if (!client && serverUrl) {
      initClient(serverUrl)
      client = getClient()
    }
    if (!client) {
      setServerBuild({ state: 'unavailable' })
      return () => {
        active = false
      }
    }
    void client.server
      .health()
      .then((health) => {
        if (active)
          setServerBuild(
            health.buildId ? { state: 'ready', buildId: health.buildId } : { state: 'ready' },
          )
      })
      .catch(() => {
        if (active) setServerBuild({ state: 'unavailable' })
      })
    return () => {
      active = false
    }
  }, [])

  const serverText =
    serverBuild.state === 'loading'
      ? '正在读取…'
      : serverBuild.state === 'unavailable'
        ? '不可用'
        : (serverBuild.buildId ?? '开发构建')

  return (
    <PageLayout>
      <PageHeader title="版本信息" backButton="/home?tab=profile" />
      <div className="flex-1 space-y-4 overflow-auto p-4">
        <BuildCard label="Web/APP" value={buildId ?? '开发构建'} />
        <BuildCard label="Server" value={serverText} />
      </div>
    </PageLayout>
  )
}

function BuildCard({ label, value }: { label: string; value: string }) {
  return (
    <section className="rounded-xl border p-4">
      <h2 className="font-medium">{label}</h2>
      <p className="mt-2 break-all font-mono text-sm text-muted-foreground">{value}</p>
    </section>
  )
}
