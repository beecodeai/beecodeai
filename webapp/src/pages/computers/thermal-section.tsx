import { Thermometer } from 'lucide-react'
import type { ThermalSensor } from '@/lib/schemas/computer-capabilities'
import { formatTemperature } from './resource-format'
export function ThermalSection({ sensors }: { sensors: ThermalSensor[] }) {
  return (
    <>
      <div className="border-b border-border px-4 py-3">
        <h2 className="text-sm font-semibold text-foreground">温度 · {sensors.length} 项</h2>
      </div>
      {sensors.length === 0 ? (
        <p className="px-4 py-6 text-center text-sm text-muted-foreground">设备未提供温度传感器</p>
      ) : (
        <div className="divide-y divide-border">
          {sensors.map((sensor) => (
            <div
              className="flex items-center gap-3 px-4 py-3"
              key={`${sensor.source}:${sensor.id}`}
            >
              <Thermometer className={thermalColor(sensor.status)} size={18} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[15px] text-foreground">{thermalLabel(sensor)}</p>
                <p className="text-xs text-muted-foreground">
                  {sensor.error ??
                    `预警 ${formatTemperature(sensor.warning_millicelsius)} · 高温 ${formatTemperature(sensor.critical_millicelsius)}`}
                </p>
              </div>
              <span className={`shrink-0 font-mono text-sm ${thermalColor(sensor.status)}`}>
                {formatTemperature(sensor.input_millicelsius)}
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

export function cpuTemperatureSummary(sensors: ThermalSensor[]): string {
  const sensor = sensors.find((entry) => entry.category === 'cpu')
  if (!sensor) return '设备未提供'
  return `${formatTemperature(sensor.input_millicelsius)} · ${thermalStatusLabel(sensor.status)}`
}

export function thermalLabel(sensor: ThermalSensor): string {
  const category = {
    cpu: 'CPU',
    'gpu-edge': 'GPU',
    'gpu-hotspot': 'GPU Hotspot',
    nvme: 'NVMe',
    memory: '内存',
    ethernet: '有线网卡',
    wifi: 'Wi-Fi',
    board: '主板',
    peripheral: '外设',
  }[sensor.category]
  return sensor.label === sensor.driver ? category : `${category} · ${sensor.label}`
}

function thermalStatusLabel(status: ThermalSensor['status']): string {
  if (status === 'unknown') return '读取失败'
  if (status === 'critical') return '高温'
  if (status === 'warning') return '预警'
  return '正常'
}

function thermalColor(status: ThermalSensor['status']): string {
  if (status === 'unknown') return 'text-muted-foreground'
  if (status === 'critical') return 'text-destructive'
  if (status === 'warning') return 'text-yellow-600'
  return 'text-emerald-600'
}
