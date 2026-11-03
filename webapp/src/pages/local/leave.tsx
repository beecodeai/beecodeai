import { useState } from 'react'
import { useNavigate } from 'react-router'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import { Card, Hint } from './parts'

/** 离开当前服务器：停本机服务与守护进程、退出登录、清除服务器地址，回到开始使用。 */
export function LeaveServerPage() {
  const runtime = useAppRuntime()
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function leave() {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await runtime.leaveServer()
      // 交回 gate：状态已回到 setup，由它渲染开始使用。
      navigate('/', { replace: true })
    } catch (cause) {
      setError(errorText(cause))
      setBusy(false)
    }
  }

  return (
    <PageLayout className="bg-muted">
      <PageHeader title="离开当前服务器" backButton />
      <main
        className="flex-1 overflow-auto p-3"
        style={{ paddingBottom: 'calc(0.75rem + var(--safe-area-bottom))' }}
      >
        <Card title="离开当前服务器？">
          <p className="text-sm leading-6 text-muted-foreground">
            离开后，这台手机的守护进程和本机服务器会停止，账号会退出登录，服务器地址会被清除；下次使用需要重新连接。服务器上的任务和数据不会删除。
          </p>
          {error && <Hint tone="error">{error}</Hint>}
          <div className="mt-4 flex gap-2">
            <Button
              variant="secondary"
              className="flex-1"
              disabled={busy}
              onClick={() => navigate(-1)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              className="flex-1"
              disabled={busy}
              onClick={() => void leave()}
            >
              离开
            </Button>
          </div>
        </Card>
      </main>
    </PageLayout>
  )
}
