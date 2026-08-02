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
  it('classifies a CPU Tctl reading with the conservative default thresholds', async () => {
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
        input_millicelsius: 90500,
        warning_millicelsius: 80000,
        critical_millicelsius: 90000,
        status: 'critical',
        hardware: {
          max_millicelsius: null,
          critical_millicelsius: null,
          alarm: null,
        },
        error: null,
      },
    ])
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
      input_millicelsius: 50000,
      warning_millicelsius: 65000,
      critical_millicelsius: 75000,
      status: 'critical',
      hardware: { max_millicelsius: 82850, critical_millicelsius: 84850, alarm: true },
    })
  })
})
