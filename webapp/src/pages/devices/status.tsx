import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import {
  canStartProvisioningOperation,
  clearProvisioningClient,
  getProvisioningClient,
  preserveProvisioningSession,
} from '@/features/provisioning/session'
import { decodeSsidForDisplay } from '@/features/provisioning/ssid'
import { useProvisioningStore } from '@/services/provisioning-store'

export function DeviceStatus() {
  const navigate = useNavigate()
  const [status, setStatus] = useState<Record<string, unknown> | null>(null)
  const [message, setMessage] = useState('正在获取设备状态…')
  const [attempt, setAttempt] = useState(0)
  const [statusPending, setStatusPending] = useState(false)
  const completedAttempt = useRef(-1)
  const client = getProvisioningClient()
  const foreground = useProvisioningStore((state) => state.foreground)
  const connection = useProvisioningStore((state) => state.connection)
  useEffect(() => {
    if (connection !== 'disconnected') return
    void clearProvisioningClient()
    navigate('/devices/discover', { replace: true })
  }, [connection, navigate])
  useEffect(() => {
    if (!client) {
      navigate('/devices/discover', { replace: true })
      return
    }
    if (!foreground || !canStartProvisioningOperation()) return
    if (completedAttempt.current === attempt) return
    completedAttempt.current = attempt
    setStatusPending(true)
    void client
      .request('device.status', {})
      .then((result) => {
        setStatus(result as Record<string, unknown>)
        setMessage('')
      })
      .catch((error) => {
        if (error instanceof Error && error.message === 'transport.disconnected') {
          void clearProvisioningClient()
          navigate('/devices/discover', { replace: true })
          return
        }
        setMessage('暂时无法获取设备状态，请重试。')
      })
      .finally(() => setStatusPending(false))
  }, [attempt, client, foreground, navigate])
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
            <dd>{wifiName(status.wifi)}</dd>
          </div>
          <div>
            <dt>IP 地址</dt>
            <dd>{ipAddresses(status.wifi)}</dd>
          </div>
          <div>
            <dt>运行时间</dt>
            <dd>{uptime(status.uptime_seconds)}</dd>
          </div>
        </dl>
      ) : (
        <p className="mt-4 text-sm text-muted-foreground">{message}</p>
      )}
      <Button
        className="mt-8"
        onClick={() => {
          void clearProvisioningClient()
          navigate('/home?tab=profile')
        }}
      >
        完成
      </Button>
      {!status && (
        <Button
          variant="outline"
          className="mt-3"
          disabled={statusPending}
          onClick={() => setAttempt((value) => value + 1)}
        >
          重试
        </Button>
      )}
      <Button
        variant="outline"
        className="mt-3"
        disabled={statusPending}
        onClick={() => {
          preserveProvisioningSession()
          navigate('/devices/network')
        }}
      >
        重新选择网络
      </Button>
    </main>
  )
}

function wifiName(value: unknown): string {
  if (!value || typeof value !== 'object') return '—'
  const ssid = (value as { ssid?: unknown }).ssid
  return ssid instanceof Uint8Array ? decodeSsidForDisplay(ssid).label : '—'
}

function ipAddresses(value: unknown): string {
  if (!value || typeof value !== 'object') return '—'
  const addresses = (value as { ip_addresses?: unknown }).ip_addresses
  return Array.isArray(addresses) && addresses.every((item) => typeof item === 'string')
    ? addresses.join('、') || '—'
    : '—'
}

function uptime(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
  const hours = Math.floor(value / 3600)
  const minutes = Math.floor((value % 3600) / 60)
  return hours ? `${hours} 小时 ${minutes} 分钟` : `${minutes} 分钟`
}
