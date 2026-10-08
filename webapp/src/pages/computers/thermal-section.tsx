import { Thermometer } from 'lucide-react'
import type { ThermalCategory, ThermalSensor } from '@/lib/schemas/computer-capabilities'
import { cn } from '@/lib/utils'
import { formatTemperature, representativeThermalSensor } from './resource-format'

interface ThermalGroup {
  key: string
  name: string
  categories: ThermalCategory[]
  sensors: ThermalSensor[]
}

const GROUP_DEFS: { key: string; name: string; categories: ThermalCategory[] }[] = [
  { key: 'cpu', name: 'CPU', categories: ['cpu'] },
  { key: 'nvme', name: '硬盘', categories: ['nvme'] },
  { key: 'gpu', name: '显卡', categories: ['gpu-edge', 'gpu-hotspot'] },
  { key: 'memory', name: '内存', categories: ['memory'] },
  { key: 'board', name: '主板', categories: ['board'] },
  { key: 'wifi', name: '无线网卡', categories: ['wifi'] },
  { key: 'ethernet', name: '有线网卡', categories: ['ethernet'] },
  { key: 'peripheral', name: '其他', categories: ['peripheral'] },
]

/** 按类别聚合，只保留有传感器的类别，顺序固定。 */
function groupSensors(sensors: ThermalSensor[]): ThermalGroup[] {
  return GROUP_DEFS.map((def) => ({
    key: def.key,
    name: def.name,
    categories: def.categories,
    sensors: sensors.filter((sensor) => def.categories.includes(sensor.category)),
  })).filter((group) => group.sensors.length > 0)
}

/** 每类的代表：CPU 取整包，其余取最高读数；显卡合并两个类别后再取最高。 */
function groupRepresentative(group: ThermalGroup): ThermalSensor | null {
  const reps = group.categories
    .map((category) => representativeThermalSensor(group.sensors, category))
    .filter((sensor): sensor is ThermalSensor => sensor !== null)
  if (reps.length === 0) return null
  if (group.key === 'cpu') return reps[0]
  const readable = reps.filter(
    (sensor): sensor is ThermalSensor & { inputMillicelsius: number } =>
      sensor.inputMillicelsius !== null,
  )
  if (readable.length === 0) return reps[0]
  return readable.reduce((hottest, sensor) =>
    sensor.inputMillicelsius > hottest.inputMillicelsius ? sensor : hottest,
  )
}

function thermalStatusText(status: ThermalSensor['status']): string {
  if (status === 'unknown') return '不可读取'
  if (status === 'critical') return '过高'
  if (status === 'warning') return '偏高'
  return '正常'
}

function thermalToneClass(status: ThermalSensor['status']): string {
  if (status === 'critical') return 'text-destructive'
  if (status === 'warning') return 'text-yellow-600'
  if (status === 'unknown') return 'text-muted-foreground'
  return ''
}

/** 异常时显示被越过的软件阈值；硬件 alarm 直接判过高时显示硬件告警。 */
function thresholdText(sensor: ThermalSensor): string | null {
  if (sensor.status === 'warning') return `预警 ${formatTemperature(sensor.warningMillicelsius)}`
  if (sensor.status === 'critical') {
    if (sensor.hardware.alarm === true) return '硬件告警'
    return `上限 ${formatTemperature(sensor.criticalMillicelsius)}`
  }
  return null
}

export function ThermalSection({ sensors }: { sensors: ThermalSensor[] }) {
  if (sensors.length === 0) {
    return (
      <p className="px-4 py-6 text-center text-sm text-muted-foreground">设备未提供温度传感器</p>
    )
  }
  return (
    <div className="divide-y divide-border">
      {groupSensors(sensors).map((group) => {
        const sensor = groupRepresentative(group)
        if (!sensor) return null
        const tone = thermalToneClass(sensor.status)
        const detail = thresholdText(sensor)
        return (
          <div className="flex items-center gap-3 px-4 py-3" key={group.key}>
            <Thermometer size={18} className={cn('shrink-0 text-muted-foreground', tone)} />
            <span className="min-w-0 flex-1 overflow-x-auto text-[15px] whitespace-nowrap">
              {group.name}
            </span>
            <span className="shrink-0 text-right">
              <span className={cn('text-sm tabular-nums', tone)}>
                {sensor.error ?? formatTemperature(sensor.inputMillicelsius)}
              </span>
              <span className={cn('ml-2 text-[13px] text-muted-foreground', tone)}>
                {thermalStatusText(sensor.status)}
              </span>
              {detail && <div className="mt-0.5 text-xs text-muted-foreground">{detail}</div>}
            </span>
          </div>
        )
      })}
    </div>
  )
}
