import {
  readdir as nodeReaddir,
  readFile as nodeReadFile,
  realpath as nodeRealpath,
} from 'node:fs/promises'

export type ThermalCategory =
  | 'cpu'
  | 'gpu-edge'
  | 'gpu-hotspot'
  | 'nvme'
  | 'memory'
  | 'ethernet'
  | 'wifi'
  | 'board'
  | 'peripheral'

export type ThermalStatus = 'normal' | 'warning' | 'critical' | 'unknown'

export interface ThermalFileSystem {
  readdir(path: string): Promise<string[]>
  readFile(path: string): Promise<string>
  realpath(path: string): Promise<string>
}

export interface ThermalSensor {
  id: string
  category: ThermalCategory
  source: 'hwmon' | 'thermal-zone'
  driver: string
  label: string
  inputMillicelsius: number | null
  warningMillicelsius: number
  criticalMillicelsius: number
  status: ThermalStatus
  hardware: {
    maxMillicelsius: number | null
    criticalMillicelsius: number | null
    alarm: boolean | null
  }
  error: string | null
}

const HWMON_ROOT = '/sys/class/hwmon'
const THERMAL_ROOT = '/sys/class/thermal'

const thresholds: Record<ThermalCategory, { warning: number; critical: number }> = {
  cpu: { warning: 90_000, critical: 95_000 },
  'gpu-edge': { warning: 80_000, critical: 90_000 },
  'gpu-hotspot': { warning: 95_000, critical: 105_000 },
  nvme: { warning: 65_000, critical: 75_000 },
  memory: { warning: 70_000, critical: 80_000 },
  ethernet: { warning: 65_000, critical: 75_000 },
  wifi: { warning: 60_000, critical: 70_000 },
  board: { warning: 60_000, critical: 70_000 },
  peripheral: { warning: 60_000, critical: 70_000 },
}

/** 处理器温度驱动：Intel coretemp、AMD k10temp/zenpower、x86 包温 zone、平台 CPU thermal */
const CPU_TEMP_DRIVERS = new Set([
  'coretemp',
  'k10temp',
  'zenpower',
  'x86_pkg_temp',
  'cpu_thermal',
  'cpu-thermal',
])
/** 处理器温度的通用通道名（跨驱动） */
const CPU_TEMP_LABEL = /^(tctl|tdie|tccd\d*|package id \d+|physical id \d+|core \d+)$/i
/** 常见有线网卡驱动 */
const ETHERNET_TEMP_DRIVER =
  /^(r8169|r8125|igb|igc|e1000|e1000e|atlantic|stmmac|tg3|bnx2|mlx4|mlx5|ax88179)/

const fs: ThermalFileSystem = {
  readdir: (path) => nodeReaddir(path),
  readFile: (path) => nodeReadFile(path, 'utf-8'),
  realpath: (path) => nodeRealpath(path),
}

export async function collectThermalSensors(
  fileSystem: ThermalFileSystem = fs,
): Promise<ThermalSensor[]> {
  const hwmonSensors = await collectHwmonSensors(fileSystem)
  const thermalZoneSensors = await collectThermalZoneSensors(fileSystem)
  return ensureUniqueIds([...hwmonSensors, ...thermalZoneSensors])
}

function ensureUniqueIds(sensors: ThermalSensor[]): ThermalSensor[] {
  const counts = new Map<string, number>()
  return sensors.map((sensor) => {
    const count = (counts.get(sensor.id) ?? 0) + 1
    counts.set(sensor.id, count)
    return count === 1 ? sensor : { ...sensor, id: `${sensor.id}.${count}` }
  })
}

async function collectHwmonSensors(fileSystem: ThermalFileSystem): Promise<ThermalSensor[]> {
  const directories = await safeReadDir(fileSystem, HWMON_ROOT)
  const sensors: ThermalSensor[] = []

  for (const directory of directories.filter((entry) => entry.startsWith('hwmon'))) {
    const path = `${HWMON_ROOT}/${directory}`
    const driver = await optionalText(fileSystem, `${path}/name`)
    if (!driver) continue
    const entries = await safeReadDir(fileSystem, path)
    const inputNames = entries.filter((entry) => /^temp\d+_input$/.test(entry)).sort()

    for (const inputName of inputNames) {
      const channel = inputName.slice(0, -'_input'.length)
      const input = await optionalTemperature(fileSystem, `${path}/${inputName}`)
      const label = (await optionalText(fileSystem, `${path}/${channel}_label`)) ?? channel
      if (driver.toLowerCase() === 'nvme' && label.toLowerCase() !== 'composite') continue
      const sensor = createSensor({
        source: 'hwmon',
        driver,
        label,
        input,
        idSuffix: channel,
      })
      sensor.hardware = {
        maxMillicelsius: await optionalTemperature(fileSystem, `${path}/${channel}_max`),
        criticalMillicelsius: await optionalTemperature(fileSystem, `${path}/${channel}_crit`),
        alarm: await optionalAlarm(fileSystem, `${path}/${channel}_alarm`),
      }
      if (sensor.hardware.alarm) sensor.status = 'critical'
      sensors.push(sensor)
    }
  }

  return sensors
}

async function collectThermalZoneSensors(fileSystem: ThermalFileSystem): Promise<ThermalSensor[]> {
  const directories = await safeReadDir(fileSystem, THERMAL_ROOT)
  const hwmonDevicePaths = await Promise.all(
    (await safeReadDir(fileSystem, HWMON_ROOT))
      .filter((entry) => entry.startsWith('hwmon'))
      .map((entry) => safeRealpath(fileSystem, `${HWMON_ROOT}/${entry}`)),
  )
  const sensors: ThermalSensor[] = []

  for (const directory of directories.filter((entry) => entry.startsWith('thermal_zone'))) {
    const path = `${THERMAL_ROOT}/${directory}`
    const canonicalPath = await safeRealpath(fileSystem, path)
    if (
      canonicalPath &&
      hwmonDevicePaths.some((devicePath) => devicePath?.startsWith(`${canonicalPath}/`))
    )
      continue
    const driver = await optionalText(fileSystem, `${path}/type`)
    if (!driver) continue
    const input = await optionalTemperature(fileSystem, `${path}/temp`)
    sensors.push(
      createSensor({ source: 'thermal-zone', driver, label: driver, input, idSuffix: directory }),
    )
  }

  return sensors
}

async function safeRealpath(fileSystem: ThermalFileSystem, path: string): Promise<string | null> {
  try {
    return await fileSystem.realpath(path)
  } catch {
    return null
  }
}

function createSensor({
  source,
  driver,
  label,
  input,
  idSuffix,
}: {
  source: ThermalSensor['source']
  driver: string
  label: string
  input: number | null
  idSuffix: string
}): ThermalSensor {
  const { category, id } = classifySensor(driver, label, idSuffix)
  const limits = thresholds[category]
  return {
    id,
    category,
    source,
    driver,
    label,
    inputMillicelsius: input,
    warningMillicelsius: limits.warning,
    criticalMillicelsius: limits.critical,
    status: classifyStatus(input, limits),
    hardware: { maxMillicelsius: null, criticalMillicelsius: null, alarm: null },
    error: input === null ? '无法读取当前温度' : null,
  }
}

function classifySensor(
  driver: string,
  label: string,
  idSuffix: string,
): { category: ThermalCategory; id: string } {
  const lowerDriver = driver.toLowerCase()
  const lowerLabel = label.toLowerCase()
  if (CPU_TEMP_DRIVERS.has(lowerDriver) || CPU_TEMP_LABEL.test(label))
    return { category: 'cpu', id: 'cpu.package' }
  if (lowerDriver === 'amdgpu') {
    return lowerLabel.includes('hotspot') || lowerLabel.includes('junction')
      ? { category: 'gpu-hotspot', id: 'gpu.hotspot' }
      : { category: 'gpu-edge', id: 'gpu.edge' }
  }
  if (lowerDriver === 'nvme' && lowerLabel === 'composite')
    return { category: 'nvme', id: 'nvme.composite' }
  if (lowerDriver.startsWith('spd')) return { category: 'memory', id: `memory.${idSuffix}` }
  if (lowerDriver.startsWith('iwlwifi') || lowerDriver.includes('bluetooth')) {
    return { category: 'wifi', id: `wifi.${idSuffix}` }
  }
  if (lowerDriver === 'acpitz') return { category: 'board', id: `board.${idSuffix}` }
  if (
    lowerLabel.includes('phy') ||
    lowerLabel.includes('mac') ||
    ETHERNET_TEMP_DRIVER.test(lowerDriver)
  ) {
    return { category: 'ethernet', id: `ethernet.${idSuffix}` }
  }
  return { category: 'peripheral', id: `${sourceSafe(driver)}.${idSuffix}` }
}

function classifyStatus(
  input: number | null,
  limits: { warning: number; critical: number },
): ThermalStatus {
  if (input === null) return 'unknown'
  if (input < limits.warning) return 'normal'
  return input >= limits.critical ? 'critical' : 'warning'
}

async function safeReadDir(fileSystem: ThermalFileSystem, path: string): Promise<string[]> {
  try {
    return await fileSystem.readdir(path)
  } catch {
    return []
  }
}

async function optionalText(fileSystem: ThermalFileSystem, path: string): Promise<string | null> {
  try {
    const text = (await fileSystem.readFile(path)).trim()
    return text || null
  } catch {
    return null
  }
}

async function optionalTemperature(
  fileSystem: ThermalFileSystem,
  path: string,
): Promise<number | null> {
  const text = await optionalText(fileSystem, path)
  if (text === null || !/^-?\d+$/.test(text)) return null
  return Number(text)
}

async function optionalAlarm(fileSystem: ThermalFileSystem, path: string): Promise<boolean | null> {
  const text = await optionalText(fileSystem, path)
  if (text === null || !/^-?\d+$/.test(text)) return null
  return Number(text) !== 0
}

function sourceSafe(value: string): string {
  return value.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-')
}
