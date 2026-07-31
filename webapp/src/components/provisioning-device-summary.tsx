import { cn } from '@/lib/utils'
import type { ProvisioningDeviceInfo } from '@/services/provisioning-store'

interface ProvisioningDeviceSummaryProps {
  deviceInfo: Record<string, unknown> | ProvisioningDeviceInfo | null
  fallbackHostname?: string
  className?: string
}

export function ProvisioningDeviceSummary({
  deviceInfo,
  fallbackHostname = 'Ubuntu 设备',
  className,
}: ProvisioningDeviceSummaryProps) {
  const hostname = infoValue(deviceInfo, 'hostname') ?? fallbackHostname
  const operatingSystem = [infoValue(deviceInfo, 'os_name'), infoValue(deviceInfo, 'os_version')]
    .filter(Boolean)
    .join(' ')
  const details = [
    infoValue(deviceInfo, 'model'),
    infoValue(deviceInfo, 'vendor'),
    operatingSystem || null,
  ].filter(Boolean)

  return (
    <div className={cn('min-w-0', className)}>
      <h2 className="break-words text-xl font-semibold tracking-tight">{hostname}</h2>
      <p className="mt-1.5 break-words text-sm leading-5 text-muted-foreground">
        {details.join(' · ') || 'Ubuntu 设备'}
      </p>
    </div>
  )
}

function infoValue(
  value: Record<string, unknown> | ProvisioningDeviceInfo | null,
  key: keyof ProvisioningDeviceInfo,
): string | null {
  const field = value?.[key]
  return typeof field === 'string' && field ? field : null
}
