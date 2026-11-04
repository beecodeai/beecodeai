import { describe, expect, it } from 'vitest'
import {
  adbSummary,
  daemonSummary,
  entryAction,
  runtimeVersionLabel,
  serverSummary,
  serverTypeLabel,
} from '@/pages/local/format'

describe('本机控制面状态文案', () => {
  it('maps server states to one label and tone', () => {
    expect(serverSummary('idle')).toEqual({ label: '未启动', tone: 'idle' })
    expect(serverSummary('installing')).toEqual({ label: '正在准备运行环境…', tone: 'warn' })
    expect(serverSummary('running')).toEqual({ label: '运行中', tone: 'ok' })
    expect(serverSummary('failed')).toEqual({ label: '启动失败', tone: 'bad' })
  })

  it('maps daemon states', () => {
    expect(daemonSummary('unconfigured')).toEqual({ label: '未配置', tone: 'idle' })
    expect(daemonSummary('starting')).toEqual({ label: '正在连接…', tone: 'warn' })
    expect(daemonSummary('running')).toEqual({ label: '运行中 · 已连接', tone: 'ok' })
    expect(daemonSummary('stopped')).toEqual({ label: '已停止', tone: 'bad' })
  })

  it('shows runtime not ready before the adb binary exists', () => {
    expect(adbSummary(false, 'off').label).toBe('运行环境未就绪')
    expect(adbSummary(true, 'waiting_pair')).toEqual({ label: '等待配对', tone: 'warn' })
    expect(adbSummary(true, 'connected')).toEqual({ label: '已连接', tone: 'ok' })
  })

  it('labels the current server without exposing the local url', () => {
    expect(serverTypeLabel(null, false)).toBe('未选择')
    expect(serverTypeLabel('http://127.0.0.1:9630', true)).toBe('本机服务器')
    expect(serverTypeLabel('http://192.0.2.5:9630', false)).toBe('远程服务器')
  })

  it('formats build ids as dates instead of internal ids', () => {
    expect(runtimeVersionLabel('20261101183000-4f59ed2fb4b0')).toBe('2026.11.01')
    expect(runtimeVersionLabel('dev')).toBe('开发版')
    expect(runtimeVersionLabel(null)).toBe('—')
  })

  it('only offers enter/reconnect when the local server is running', () => {
    expect(
      entryAction({
        serverState: 'running',
        currentUrl: null,
        isLocalUrl: false,
        appReady: false,
      }),
    ).toBe('enter')
    expect(
      entryAction({
        serverState: 'running',
        currentUrl: 'http://127.0.0.1:9630',
        isLocalUrl: true,
        appReady: false,
      }),
    ).toBe('reconnect')
    expect(
      entryAction({
        serverState: 'running',
        currentUrl: 'http://127.0.0.1:9630',
        isLocalUrl: true,
        appReady: true,
      }),
    ).toBeNull()
    expect(
      entryAction({
        serverState: 'idle',
        currentUrl: null,
        isLocalUrl: false,
        appReady: false,
      }),
    ).toBeNull()
  })
})
