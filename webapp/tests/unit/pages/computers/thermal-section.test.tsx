import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import {
  cpuTemperatureSummary,
  ThermalSection,
  thermalLabel,
} from '@/pages/computers/thermal-section'

const unreadableCpu = {
  id: 'cpu.package',
  category: 'cpu' as const,
  source: 'hwmon' as const,
  driver: 'k10temp',
  label: 'Tctl',
  input_millicelsius: null,
  warning_millicelsius: 80000,
  critical_millicelsius: 90000,
  status: 'unknown' as const,
  hardware: { max_millicelsius: null, critical_millicelsius: null, alarm: null },
  error: '无法读取当前温度',
}

describe('ThermalSection', () => {
  it('renders an unreadable sensor as unavailable and exposes its error', () => {
    render(<ThermalSection sensors={[unreadableCpu]} />)

    expect(screen.getByText('CPU · Tctl')).toBeInTheDocument()
    expect(screen.getByText('无法读取当前温度')).toBeInTheDocument()
    expect(screen.getByText('不可读取')).toBeInTheDocument()
  })

  it('summarizes an unreadable CPU as a failed read', () => {
    expect(cpuTemperatureSummary([unreadableCpu])).toBe('不可读取 · 读取失败')
  })

  it('does not repeat the driver for sensors whose label is the driver', () => {
    expect(
      thermalLabel({ ...unreadableCpu, category: 'board', driver: 'acpitz', label: 'acpitz' }),
    ).toBe('主板')
  })
})
