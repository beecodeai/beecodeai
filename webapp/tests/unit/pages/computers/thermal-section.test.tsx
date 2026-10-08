import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { ThermalSensor } from '@/lib/schemas/computer-capabilities'
import { ThermalSection } from '@/pages/computers/thermal-section'

function sensor(over: Partial<ThermalSensor>): ThermalSensor {
  return {
    id: 'cpu.package',
    category: 'cpu',
    source: 'hwmon',
    driver: 'k10temp',
    label: 'Tctl',
    inputMillicelsius: 50000,
    warningMillicelsius: 90000,
    criticalMillicelsius: 95000,
    status: 'normal',
    hardware: { maxMillicelsius: null, criticalMillicelsius: null, alarm: null },
    error: null,
    ...over,
  }
}

describe('ThermalSection', () => {
  it('把不可读传感器显示为不可读取并透出原因', () => {
    render(
      <ThermalSection
        sensors={[
          sensor({ inputMillicelsius: null, status: 'unknown', error: '无法读取当前温度' }),
        ]}
      />,
    )

    expect(screen.getByText('CPU')).toBeInTheDocument()
    expect(screen.getByText('无法读取当前温度')).toBeInTheDocument()
    expect(screen.getByText('不可读取')).toBeInTheDocument()
  })

  it('CPU 只出一行，取整包而不是逐个核心', () => {
    render(
      <ThermalSection
        sensors={[
          sensor({
            id: 'pkg',
            label: 'Package id 0',
            driver: 'coretemp',
            inputMillicelsius: 52000,
          }),
          sensor({ id: 'core0', label: 'Core 0', driver: 'coretemp', inputMillicelsius: 88000 }),
          sensor({ id: 'core1', label: 'Core 1', driver: 'coretemp', inputMillicelsius: 60000 }),
        ]}
      />,
    )

    expect(screen.getAllByText('CPU')).toHaveLength(1)
    expect(screen.getByText('52.0°C')).toBeInTheDocument()
  })

  it('异常时显示软件阈值', () => {
    render(
      <ThermalSection
        sensors={[
          sensor({
            id: 'nvme.composite',
            category: 'nvme',
            driver: 'nvme',
            label: 'Composite',
            inputMillicelsius: 70000,
            warningMillicelsius: 65000,
            criticalMillicelsius: 75000,
            status: 'warning',
          }),
        ]}
      />,
    )

    expect(screen.getByText('硬盘')).toBeInTheDocument()
    expect(screen.getByText('偏高')).toBeInTheDocument()
    expect(screen.getByText('预警 65.0°C')).toBeInTheDocument()
  })

  it('没有传感器时显示空态', () => {
    render(<ThermalSection sensors={[]} />)
    expect(screen.getByText('设备未提供温度传感器')).toBeInTheDocument()
  })
})
