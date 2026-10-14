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
import { getIdleTimeoutMs, getResourceMonitorIntervalMs } from '../../src/env-config'

// Service cwd is an explicit deployment contract now; the unit generator must
// never fall back to the installer's ambient cwd (task 44083).
const serviceCwd = process.cwd()

describe('generateServiceFile', () => {
  it('生成 systemd 能实际解析的 unit', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'beecodeai-service-'))
    const serviceFile = join(tempDir, 'beecodeai-test.service')
    writeFileSync(serviceFile, generateServiceFile({ deployment: 'v6', cwd: serviceCwd }))

    try {
      expect(() => execFileSync('systemd-analyze', ['verify', serviceFile])).not.toThrow()
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('binds the generated service to the v6 deployment environment', () => {
    const content = generateServiceFile({ deployment: 'v6', cwd: serviceCwd })

    expect(content).toMatch(/^Environment=BEECODEAI_ENV=v6$/m)
    expect(content).not.toContain('dist/index.js')
  })

  it('ExecStart 只执行正式单文件', () => {
    const content = generateServiceFile({
      deployment: 'v6',
      cwd: serviceCwd,
      executablePath: '/opt/beecodeai/beecodeai',
    })
    expect(content).toContain('ExecStart="/opt/beecodeai/beecodeai" "daemon" "run"')
    expect(content).not.toMatch(/(?:node|tsx|npx|dist\/|\.m?[jt]s(?:"|\s|$))/)
  })

  it('不设置 Environment=PORT（端口由 --port 参数控制）', () => {
    const content = generateServiceFile({ deployment: 'v6', cwd: serviceCwd })
    expect(content).not.toMatch(/^Environment=PORT=/m)
  })

  it('不把安装调用者的 PATH 快照写入 unit', () => {
    const content = generateServiceFile({ deployment: 'v6', cwd: serviceCwd })
    expect(content).not.toMatch(/^Environment=PATH=/m)
    expect(content).not.toContain(process.env.PATH ?? '')
  })

  it('正确引用并转义包含空格、引号、反斜杠和 systemd specifier 的路径', () => {
    const content = generateServiceFile({
      deployment: 'v6',
      cwd: '/opt/Bee Code%/daemon',
      executablePath: '/opt/Bee Code%/beecodeai',
      user: 'test-user',
    })

    expect(content).toContain('WorkingDirectory=/opt/Bee Code%%/daemon')
    expect(content).toContain('ExecStart="/opt/Bee Code%%/beecodeai" "daemon" "run"')
  })

  it('英文短句描述并带上部署代号', () => {
    const content = generateServiceFile({ deployment: 'v6', cwd: serviceCwd })
    expect(content).toMatch(/^Description=BeeCodeAI Daemon \(v6\)$/m)
  })

  it('不再写冗余的 HOME/HOST（systemd 按 User= 自动设置 HOME）', () => {
    const content = generateServiceFile({ deployment: 'v6', cwd: serviceCwd })
    expect(content).not.toMatch(/^Environment=HOME=/m)
    expect(content).not.toMatch(/^Environment=HOST=/m)
  })

  it('does not encode a configurable listener port in the production unit', () => {
    const content = generateServiceFile({ deployment: 'v6', cwd: serviceCwd })
    expect(content).not.toContain('--port')
    expect(content).not.toMatch(/^Environment=(?:PORT|BEECODEAI_PORT|BEECODEAI_DIR)=/m)
  })

  it('binds an explicit deployment and port for a non-default deployment', () => {
    const content = generateServiceFile({ deployment: 'v6-test1', cwd: serviceCwd, port: 9701 })
    expect(content).toMatch(/^Environment=BEECODEAI_ENV=v6-test1$/m)
    expect(content).toMatch(/^Environment=BEECODEAI_PORT=9701$/m)
    expect(content).toMatch(/^SyslogIdentifier=beecodeai-daemon-v6-test1$/m)
  })

  it('keeps the default deployment unit free of a port variable', () => {
    const content = generateServiceFile({ deployment: 'v6', cwd: serviceCwd })
    expect(content).toMatch(/^Environment=BEECODEAI_ENV=v6$/m)
    expect(content).not.toMatch(/^Environment=BEECODEAI_PORT=/m)
  })

  it('无限重启 + 退避：关闭启动频率限制，间隔退避到 300s', () => {
    const content = generateServiceFile({ deployment: 'v6', cwd: serviceCwd })
    expect(content).toMatch(/^StartLimitIntervalSec=0$/m)
    expect(content).not.toMatch(/^StartLimitBurst=/m)
    expect(content).toMatch(/^Restart=always$/m)
    expect(content).toMatch(/^RestartSec=5$/m)
    expect(content).toMatch(/^RestartSteps=5$/m)
    expect(content).toMatch(/^RestartMaxDelaySec=300$/m)
    expect(content).toMatch(/^KillMode=mixed$/m)
    expect(content).toMatch(/^KillSignal=SIGTERM$/m)
    expect(content).toMatch(/^Type=simple$/m)
  })

  it('配置资源限制防止异常子进程拖垮系统', () => {
    const content = generateServiceFile({ deployment: 'v6', cwd: serviceCwd })
    // 内存限额：百分比化，运行时按本机物理内存换算
    // MemoryHigh=70%（软线），MemoryMax=80%（硬上限）
    expect(content).toMatch(/^\s*MemoryHigh=\d+%$/m)
    expect(content).toMatch(/^\s*MemoryMax=\d+%$/m)
    // CPU 配额：百分比化，运行时按本机核数换算
    expect(content).toMatch(/^\s*CPUQuota=\d+%$/m)
    // IO 权重：固定策略值（相对权重，与系统资源无关）
    expect(content).toMatch(/^IOWeight=80$/m)
    // fd 上限交给内核按本机 fs.nr_open 解析（不再写死 65536）
    expect(content).toMatch(/^LimitNOFILE=infinity$/m)
    // 不写 TasksMax，用 systemd 按本机 pid_max 派生的 DefaultTasksMax
    expect(content).not.toMatch(/^TasksMax=/m)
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
      const content = generateServiceFile({ deployment: 'v6', cwd: serviceCwd })
      const match = content.match(/^\s*CPUQuota=(\d+)%$/m)
      expect(match).not.toBeNull()
      const quota = Number(match![1])
      // 值等于「配置百分比 × 本机核数」；多核机上必然 > 100
      expect(quota % cpus().length).toBe(0)
      expect(quota).toBeGreaterThanOrEqual(cpus().length) // 每核至少 1%（percent≥1）
      if (cpus().length > 1) expect(quota).toBeGreaterThan(100)
    })
  })

  it('idle/monitor 值收敛到代码默认（1h/5s），单元不再写这两行', () => {
    const content = generateServiceFile({ deployment: 'v6', cwd: serviceCwd })
    expect(content).not.toMatch(/^Environment=BEECODEAI_IDLE_TIMEOUT_MS=/m)
    expect(content).not.toMatch(/^Environment=BEECODEAI_RESOURCE_MONITOR_INTERVAL_MS=/m)
    expect(getIdleTimeoutMs()).toBe(60 * 60_000)
    expect(getResourceMonitorIntervalMs()).toBe(5000)
  })

  it('WorkingDirectory 来自显式传入的部署数据根，而不是安装时的 ambient cwd', () => {
    const content = generateServiceFile({ deployment: 'v6', cwd: '/var/lib/beecodeai-v6' })
    expect(content).toContain('WorkingDirectory=/var/lib/beecodeai-v6')
  })

  it('生成完整的 systemd unit 框架', () => {
    const content = generateServiceFile({ deployment: 'v6', cwd: serviceCwd })
    expect(content).toContain('[Unit]')
    expect(content).toContain('[Service]')
    expect(content).toContain('[Install]')
    expect(content).toContain('WantedBy=multi-user.target')
  })
})
