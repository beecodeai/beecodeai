import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import { getProvisioningClient } from '@/features/provisioning/session'

export function DeviceStatus() {
  const navigate = useNavigate()
  const [status, setStatus] = useState<Record<string, unknown> | null>(null)
  const client = getProvisioningClient()
  useEffect(() => {
    if (!client) {
      navigate('/devices/discover', { replace: true })
      return
    }
    void client
      .request('device.status', {})
      .then((result) => setStatus(result as Record<string, unknown>))
      .catch(() => navigate('/devices/discover', { replace: true }))
  }, [client, navigate])
  return (
    <main className="flex flex-1 flex-col bg-background px-5 pt-8">
      <h1 className="text-xl font-semibold">设备状态</h1>
      {status ? (
        <dl className="mt-5 space-y-3">
          <div>
            <dt>设备名称</dt>
            <dd>{String(status.hostname ?? '—')}</dd>
          </div>
          <div>
            <dt>当前网络</dt>
            <dd>{String((status.wifi as { state?: string } | undefined)?.state ?? '—')}</dd>
          </div>
        </dl>
      ) : (
        <p className="mt-4 text-sm text-muted-foreground">正在获取设备状态…</p>
      )}
      <Button className="mt-8" onClick={() => navigate('/home?tab=profile')}>
        完成
      </Button>
    </main>
  )
}
