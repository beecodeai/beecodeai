/**
 * generateServiceFile 单元测试
 *
 * 验证 daemon install 生成的 systemd unit 文件满足统一部署约定：
 * - ExecStart 只执行正式单文件，不依赖 Node、源码或 dist JS
 * - 禁止把安装命令调用者的 PATH 快照写进 unit
 * - 端口通过 --port 命令行参数传递，不再用 Environment=PORT（冗余且易误解）
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  computeDaemonCpuQuotaPercent,
  generateServiceFile,
} from '../../src/cli/daemon-service-linux'

describe('generateServiceFile', () => {
  it('生成 systemd 能实际解析的 unit', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'beecodeai-service-'))
    const serviceFile = join(tempDir, 'beecodeai-test.service')
    writeFileSync(serviceFile, generateServiceFile({ deployment: 'v6' }))

    try {
      expect(() => execFileSync('systemd-analyze', ['verify', serviceFile])).not.toThrow()
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('binds the generated service to the v6 deployment environment', () => {
    const content = generateServiceFile({ deployment: 'v6' })

    expect(content).toMatch(/^Environment=BEECODEAI_ENV=v6$/m)
    expect(content).not.toContain('dist/index.js')
  })

  it('ExecStart 只执行正式单文件', () => {
    const content = generateServiceFile({
      deployment: 'v6',
      executablePath: '/opt/beecodeai/beecodeai',
    })
    expect(content).toContain('ExecStart="/opt/beecodeai/beecodeai" "daemon" "run"')
    expect(content).not.toMatch(/(?:node|tsx|npx|dist\/|\.m?[jt]s(?:"|\s|$))/)
  })

  it('不设置 Environment=PORT（端口由 --port 参数控制）', () => {
    const content = generateServiceFile({ deployment: 'v6' })
    expect(content).not.toMatch(/^Environment=PORT=/m)
  })

  it('不把安装调用者的 PATH 快照写入 unit', () => {
    const content = generateServiceFile({ deployment: 'v6' })
    expect(content).not.toMatch(/^Environment=PATH=/m)
    expect(content).not.toContain(process.env.PATH ?? '')
  })

  it('正确引用并转义包含空格、引号、反斜杠和 systemd specifier 的路径', () => {
    const content = generateServiceFile({
      deployment: 'v6',
      cwd: '/opt/Bee Code%/daemon',
      home: '/home/test user%/with"quote\\tail',
      executablePath: '/opt/Bee Code%/beecodeai',
      user: 'test-user',
    })

    expect(content).toContain('WorkingDirectory=/opt/Bee Code%%/daemon')
    expect(content).toContain('Environment="HOME=/home/test user%%/with\\"quote\\\\tail"')
    expect(content).toContain('ExecStart="/opt/Bee Code%%/beecodeai" "daemon" "run"')
  })

  it('does not encode a configurable listener port in the production unit', () => {
    const content = generateServiceFile({ deployment: 'v6' })
    expect(content).not.toContain('--port')
    expect(content).not.toMatch(/^Environment=(?:PORT|BEECODEAI_PORT|BEECODEAI_DIR)=/m)
  })

  it('binds an explicit deployment and port for a non-default deployment', () => {
    const content = generateServiceFile({ deployment: 'v6-test1', port: 9701 })
    expect(content).toMatch(/^Environment=BEECODEAI_ENV=v6-test1$/m)
    expect(content).toMatch(/^Environment=BEECODEAI_PORT=9701$/m)
    expect(content).toMatch(/^SyslogIdentifier=beecodeai-daemon-v6-test1$/m)
  })

  it('keeps the default deployment unit free of a port variable', () => {
    const content = generateServiceFile({ deployment: 'v6' })
    expect(content).toMatch(/^Environment=BEECODEAI_ENV=v6$/m)
    expect(content).not.toMatch(/^Environment=BEECODEAI_PORT=/m)
  })

  it('保留关键 systemd 进程管理配置', () => {
    const content = generateServiceFile({ deployment: 'v6' })
    expect(content).toMatch(/^Restart=always$/m)
    expect(content).toMatch(/^KillMode=mixed$/m)
    expect(content).toMatch(/^KillSignal=SIGTERM$/m)
    expect(content).toMatch(/^Type=simple$/m)
  })

  it('配置资源限制防止异常子进程拖垮系统', () => {
    const content = generateServiceFile({ deployment: 'v6' })
    // 内存限额：百分比化，运行时按本机物理内存换算
    // MemoryHigh=70%（软线），MemoryMax=80%（硬上限）
    expect(content).toMatch(/^\s*MemoryHigh=\d+%$/m)
    expect(content).toMatch(/^\s*MemoryMax=\d+%$/m)
    // CPU 配额：百分比化，运行时按本机核数换算
    expect(content).toMatch(/^\s*CPUQuota=\d+%$/m)
    // 进程/线程数上限：防 fork 炸弹与进程泄漏
    expect(content).toMatch(/^TasksMax=100000$/m)
    // OOM 时只杀越界子进程，daemon 继续运行（而非重启整个服务）
    expect(content).toMatch(/^OOMPolicy=continue$/m)
  })

  describe('CPUQuota 按全系统核数换算（systemd 的 CPUQuota=N% 相对单核）', () => {
    it('computeDaemonCpuQuotaPercent = 配置百分比 × 核数', () => {
      // systemd CPUQuota=100% = 1 核；要「全系统 80%」需写 80×nproc%
      expect(computeDaemonCpuQuotaPercent(80, 16)).toBe(1280)
      expect(computeDaemonCpuQuotaPercent(80, 8)).toBe(640)
      expect(computeDaemonCpuQuotaPercent(80, 1)).toBe(80)
      expect(computeDaemonCpuQuotaPercent(50, 4)).toBe(200)
    })

    it('生成的 CPUQuota 已乘本机核数（不再是单核百分比）', () => {
      const content = generateServiceFile({ deployment: 'v6' })
      const match = content.match(/^\s*CPUQuota=(\d+)%$/m)
      expect(match).not.toBeNull()
      const quota = Number(match![1])
      // 值等于「配置百分比 × 本机核数」；多核机上必然 > 100
      expect(quota % cpus().length).toBe(0)
      expect(quota).toBeGreaterThanOrEqual(cpus().length) // 每核至少 1%（percent≥1）
      if (cpus().length > 1) expect(quota).toBeGreaterThan(100)
    })
  })

  it('通过环境变量把 idle 超时设为 1 小时（默认 24h 太长导致进程堆积）', () => {
    const content = generateServiceFile({ deployment: 'v6' })
    expect(content).toMatch(/^Environment=BEECODEAI_IDLE_TIMEOUT_MS=3600000$/m)
  })

  it('显式落地资源监控采样间隔为 5s（不依赖代码隐性默认）', () => {
    const content = generateServiceFile({ deployment: 'v6' })
    expect(content).toMatch(/^Environment=BEECODEAI_RESOURCE_MONITOR_INTERVAL_MS=5000$/m)
  })

  it('WorkingDirectory 来自当前 cwd', () => {
    const content = generateServiceFile({ deployment: 'v6' })
    expect(content).toContain(`WorkingDirectory=${process.cwd()}`)
  })

  it('生成完整的 systemd unit 框架', () => {
    const content = generateServiceFile({ deployment: 'v6' })
    expect(content).toContain('[Unit]')
    expect(content).toContain('[Service]')
    expect(content).toContain('[Install]')
    expect(content).toContain('WantedBy=multi-user.target')
  })
})
