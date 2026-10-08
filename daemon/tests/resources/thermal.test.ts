import { describe, expect, it } from 'vitest'
import { collectThermalSensors, type ThermalFileSystem } from '../../src/resources/thermal'

function thermalFs(
  files: Record<string, string>,
  directories: Record<string, string[]>,
): ThermalFileSystem {
  return {
    readdir: async (path) => directories[path] ?? [],
    realpath: async (path) => path,
    readFile: async (path) => {
      const value = files[path]
      if (value === undefined) throw new Error(`ENOENT: ${path}`)
      return value
    },
  }
}

describe('collectThermalSensors', () => {
  it('classifies a CPU Tctl reading with the 90/95 application thresholds', async () => {
    const sensors = await collectThermalSensors(
      thermalFs(
        {
          '/sys/class/hwmon/hwmon0/name': 'k10temp\n',
          '/sys/class/hwmon/hwmon0/temp1_label': 'Tctl\n',
          '/sys/class/hwmon/hwmon0/temp1_input': '90500\n',
        },
        {
          '/sys/class/hwmon': ['hwmon0'],
          '/sys/class/hwmon/hwmon0': ['name', 'temp1_label', 'temp1_input'],
          '/sys/class/thermal': [],
        },
      ),
    )

    expect(sensors).toEqual([
      {
        id: 'cpu.package',
        category: 'cpu',
        source: 'hwmon',
        driver: 'k10temp',
        label: 'Tctl',
        inputMillicelsius: 90500,
        warningMillicelsius: 90000,
        criticalMillicelsius: 95000,
        status: 'warning',
        hardware: {
          maxMillicelsius: null,
          criticalMillicelsius: null,
          alarm: null,
        },
        error: null,
      },
    ])
  })

  it('classifies Intel coretemp package and cores as one CPU category', async () => {
    const sensors = await collectThermalSensors(
      thermalFs(
        {
          '/sys/class/hwmon/hwmon0/name': 'coretemp\n',
          '/sys/class/hwmon/hwmon0/temp1_label': 'Package id 0\n',
          '/sys/class/hwmon/hwmon0/temp1_input': '52000\n',
          '/sys/class/hwmon/hwmon0/temp2_label': 'Core 0\n',
          '/sys/class/hwmon/hwmon0/temp2_input': '50000\n',
        },
        {
          '/sys/class/hwmon': ['hwmon0'],
          '/sys/class/hwmon/hwmon0': [
            'name',
            'temp1_label',
            'temp1_input',
            'temp2_label',
            'temp2_input',
          ],
          '/sys/class/thermal': [],
        },
      ),
    )

    expect(sensors).toMatchObject([
      { category: 'cpu', driver: 'coretemp', label: 'Package id 0', status: 'normal' },
      { category: 'cpu', driver: 'coretemp', label: 'Core 0', status: 'normal' },
    ])
  })

  it('recognizes a wired NIC by driver even without a PHY label', async () => {
    const sensors = await collectThermalSensors(
      thermalFs(
        {
          '/sys/class/hwmon/hwmon0/name': 'r8169\n',
          '/sys/class/hwmon/hwmon0/temp1_input': '48000\n',
        },
        {
          '/sys/class/hwmon': ['hwmon0'],
          '/sys/class/hwmon/hwmon0': ['name', 'temp1_input'],
          '/sys/class/thermal': [],
        },
      ),
    )

    expect(sensors[0]).toMatchObject({ category: 'ethernet', driver: 'r8169' })
  })

  it('treats an asserted hardware alarm as critical even below the application threshold', async () => {
    const sensors = await collectThermalSensors(
      thermalFs(
        {
          '/sys/class/hwmon/hwmon0/name': 'nvme\n',
          '/sys/class/hwmon/hwmon0/temp1_label': 'Composite\n',
          '/sys/class/hwmon/hwmon0/temp1_input': '50000\n',
          '/sys/class/hwmon/hwmon0/temp1_max': '82850\n',
          '/sys/class/hwmon/hwmon0/temp1_crit': '84850\n',
          '/sys/class/hwmon/hwmon0/temp1_alarm': '1\n',
        },
        {
          '/sys/class/hwmon': ['hwmon0'],
          '/sys/class/hwmon/hwmon0': [
            'name',
            'temp1_label',
            'temp1_input',
            'temp1_max',
            'temp1_crit',
            'temp1_alarm',
          ],
          '/sys/class/thermal': [],
        },
      ),
    )

    expect(sensors[0]).toMatchObject({
      category: 'nvme',
      inputMillicelsius: 50000,
      warningMillicelsius: 65000,
      criticalMillicelsius: 75000,
      status: 'critical',
      hardware: { maxMillicelsius: 82850, criticalMillicelsius: 84850, alarm: true },
    })
  })

  it('returns no sensors when neither sysfs directory is available', async () => {
    await expect(collectThermalSensors(thermalFs({}, {}))).resolves.toEqual([])
  })

  it('exposes an unreadable input as an unknown sensor with its error', async () => {
    const sensors = await collectThermalSensors(
      thermalFs(
        {
          '/sys/class/hwmon/hwmon0/name': 'k10temp\n',
          '/sys/class/hwmon/hwmon0/temp1_label': 'Tctl\n',
        },
        {
          '/sys/class/hwmon': ['hwmon0'],
          '/sys/class/hwmon/hwmon0': ['name', 'temp1_label', 'temp1_input'],
          '/sys/class/thermal': [],
        },
      ),
    )

    expect(sensors).toMatchObject([
      {
        id: 'cpu.package',
        inputMillicelsius: null,
        status: 'unknown',
        error: '无法读取当前温度',
      },
    ])
  })

  it('keeps only the NVMe Composite sensor and ignores auxiliary channels', async () => {
    const sensors = await collectThermalSensors(
      thermalFs(
        {
          '/sys/class/hwmon/hwmon0/name': 'nvme\n',
          '/sys/class/hwmon/hwmon0/temp1_label': 'Composite\n',
          '/sys/class/hwmon/hwmon0/temp1_input': '35900\n',
          '/sys/class/hwmon/hwmon0/temp2_label': 'Sensor 1\n',
          '/sys/class/hwmon/hwmon0/temp2_input': '40900\n',
          '/sys/class/hwmon/hwmon0/temp2_max': '65261850\n',
          '/sys/class/hwmon/hwmon0/temp3_label': 'Sensor 2\n',
          '/sys/class/hwmon/hwmon0/temp3_input': '33900\n',
        },
        {
          '/sys/class/hwmon': ['hwmon0'],
          '/sys/class/hwmon/hwmon0': [
            'name',
            'temp1_label',
            'temp1_input',
            'temp2_label',
            'temp2_input',
            'temp2_max',
            'temp3_label',
            'temp3_input',
          ],
          '/sys/class/thermal': [],
        },
      ),
    )

    expect(sensors).toHaveLength(1)
    expect(sensors[0]).toMatchObject({
      id: 'nvme.composite',
      category: 'nvme',
      inputMillicelsius: 35900,
      status: 'normal',
    })
  })

  it('does not let an implausible hardware maximum affect NVMe status', async () => {
    const sensors = await collectThermalSensors(
      thermalFs(
        {
          '/sys/class/hwmon/hwmon0/name': 'nvme\n',
          '/sys/class/hwmon/hwmon0/temp1_label': 'Composite\n',
          '/sys/class/hwmon/hwmon0/temp1_input': '70000\n',
          '/sys/class/hwmon/hwmon0/temp1_max': '65261850\n',
        },
        {
          '/sys/class/hwmon': ['hwmon0'],
          '/sys/class/hwmon/hwmon0': ['name', 'temp1_label', 'temp1_input', 'temp1_max'],
          '/sys/class/thermal': [],
        },
      ),
    )

    expect(sensors[0]).toMatchObject({
      status: 'warning',
      hardware: { maxMillicelsius: 65261850 },
    })
  })

  it('skips a thermal zone already represented by an hwmon device below its real path', async () => {
    const files = {
      '/sys/class/hwmon/hwmon0/name': 'acpitz\n',
      '/sys/class/hwmon/hwmon0/temp1_input': '30000\n',
      '/sys/class/thermal/thermal_zone0/type': 'acpitz\n',
      '/sys/class/thermal/thermal_zone0/temp': '30000\n',
    }
    const base = thermalFs(files, {
      '/sys/class/hwmon': ['hwmon0'],
      '/sys/class/hwmon/hwmon0': ['name', 'temp1_input'],
      '/sys/class/thermal': ['thermal_zone0'],
    })
    const sensors = await collectThermalSensors({
      ...base,
      realpath: async (path) => {
        if (path === '/sys/class/thermal/thermal_zone0')
          return '/sys/devices/virtual/thermal/thermal_zone0'
        if (path === '/sys/class/hwmon/hwmon0')
          return '/sys/devices/virtual/thermal/thermal_zone0/hwmon0'
        return path
      },
    })

    expect(sensors).toHaveLength(1)
    expect(sensors[0]).toMatchObject({ source: 'hwmon', category: 'board' })
  })

  it('collects a standalone thermal zone without an hwmon mapping', async () => {
    const sensors = await collectThermalSensors(
      thermalFs(
        {
          '/sys/class/thermal/thermal_zone0/type': 'soc-thermal\n',
          '/sys/class/thermal/thermal_zone0/temp': '61000\n',
        },
        {
          '/sys/class/hwmon': [],
          '/sys/class/thermal': ['thermal_zone0'],
        },
      ),
    )

    expect(sensors).toMatchObject([
      {
        id: 'soc-thermal.thermal_zone0',
        source: 'thermal-zone',
        category: 'peripheral',
        status: 'warning',
      },
    ])
  })

  it('uses the channel as label when label is absent and keeps non-contiguous channels', async () => {
    const sensors = await collectThermalSensors(
      thermalFs(
        {
          '/sys/class/hwmon/hwmon0/name': 'iwlwifi_1\n',
          '/sys/class/hwmon/hwmon0/temp1_input': '56000\n',
          '/sys/class/hwmon/hwmon0/temp3_input': '70000\n',
        },
        {
          '/sys/class/hwmon': ['hwmon0'],
          '/sys/class/hwmon/hwmon0': ['name', 'temp1_input', 'temp3_input'],
          '/sys/class/thermal': [],
        },
      ),
    )

    expect(sensors).toMatchObject([
      { id: 'wifi.temp1', label: 'temp1', category: 'wifi', status: 'normal' },
      { id: 'wifi.temp3', label: 'temp3', category: 'wifi', status: 'critical' },
    ])
  })

  it('makes otherwise identical memory sensor ids unique', async () => {
    const sensors = await collectThermalSensors(
      thermalFs(
        {
          '/sys/class/hwmon/hwmon0/name': 'spd5118\n',
          '/sys/class/hwmon/hwmon0/temp1_input': '40800\n',
          '/sys/class/hwmon/hwmon1/name': 'spd5118\n',
          '/sys/class/hwmon/hwmon1/temp1_input': '42800\n',
        },
        {
          '/sys/class/hwmon': ['hwmon0', 'hwmon1'],
          '/sys/class/hwmon/hwmon0': ['name', 'temp1_input'],
          '/sys/class/hwmon/hwmon1': ['name', 'temp1_input'],
          '/sys/class/thermal': [],
        },
      ),
    )

    expect(sensors.map((sensor) => sensor.id)).toEqual(['memory.temp1', 'memory.temp1.2'])
  })

  it('applies exact application thresholds across representative categories', async () => {
    const sensors = await collectThermalSensors(
      thermalFs(
        {
          '/sys/class/hwmon/hwmon0/name': 'amdgpu\n',
          '/sys/class/hwmon/hwmon0/temp1_label': 'edge\n',
          '/sys/class/hwmon/hwmon0/temp1_input': '80000\n',
          '/sys/class/hwmon/hwmon0/temp2_label': 'hotspot\n',
          '/sys/class/hwmon/hwmon0/temp2_input': '105000\n',
          '/sys/class/hwmon/hwmon1/name': 'igc\n',
          '/sys/class/hwmon/hwmon1/temp1_label': 'PHY Temperature\n',
          '/sys/class/hwmon/hwmon1/temp1_input': '75000\n',
        },
        {
          '/sys/class/hwmon': ['hwmon0', 'hwmon1'],
          '/sys/class/hwmon/hwmon0': [
            'name',
            'temp1_label',
            'temp1_input',
            'temp2_label',
            'temp2_input',
          ],
          '/sys/class/hwmon/hwmon1': ['name', 'temp1_label', 'temp1_input'],
          '/sys/class/thermal': [],
        },
      ),
    )

    expect(sensors).toMatchObject([
      {
        category: 'gpu-edge',
        warningMillicelsius: 80000,
        criticalMillicelsius: 90000,
        status: 'warning',
      },
      {
        category: 'gpu-hotspot',
        warningMillicelsius: 95000,
        criticalMillicelsius: 105000,
        status: 'critical',
      },
      {
        category: 'ethernet',
        warningMillicelsius: 65000,
        criticalMillicelsius: 75000,
        status: 'critical',
      },
    ])
  })
})
