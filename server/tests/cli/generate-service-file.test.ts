/**
 * generateServiceFile 单元测试
 *
 * 验证 daemon install 生成的 systemd unit 文件满足统一部署约定：
 * - ExecStart 必须走 CLI 入口（src/cli/index.ts daemon run），不能直接调 src/index.ts
 * - 必须用绝对宿主 Node + 项目内 tsx CLI 加载 TypeScript
 * - 禁止把安装命令调用者的 PATH 快照写进 unit
 * - 端口通过 --port 命令行参数传递，不再用 Environment=PORT（冗余且易误解）
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { computeDaemonCpuQuotaPercent, generateServiceFile } from '../../src/cli/commands/daemon'
import { DEPLOY_PORT } from '../../src/env-config'

describe('generateServiceFile', () => {
  it('生成 systemd 能实际解析的 unit', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'beecodeai-service-'))
    const serviceFile = join(tempDir, 'beecodeai-test.service')
    writeFileSync(serviceFile, generateServiceFile(9689))

    try {
      expect(() => execFileSync('systemd-analyze', ['verify', serviceFile])).not.toThrow()
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('binds the generated service to the v6 deployment environment', () => {
    const content = generateServiceFile(DEPLOY_PORT)

    expect(content).toMatch(/^Environment=BEECODEAI_ENV=v6$/m)
    expect(content).toContain('"daemon" "run" "--port" "9690"')
  })

  it('ExecStart 通过 cli daemon run 入口启动', () => {
    const content = generateServiceFile(9689)
    expect(content).toMatch(/src\/cli\/index\.ts" "daemon" "run" "--port" "9689"/)
  })

  it('使用绝对宿主 Node 和项目内 tsx CLI 启动（不依赖 service PATH）', () => {
    const content = generateServiceFile(9689)
    expect(content).toContain(`ExecStart="${process.execPath}"`)
    expect(content).toMatch(/node_modules\/tsx\/dist\/cli\.mjs/)
    expect(content).not.toMatch(/node_modules\/\.bin\/tsx/)
    // 不能用 bare specifier `--import tsx`，否则在非项目目录下 Node 解析失败
    expect(content).not.toMatch(/--import\s+tsx/)
    // 不能用 npx（额外解析开销）
    expect(content).not.toMatch(/\bnpx\b/)
  })

  it('ExecStart 指向 src/cli/index.ts（不直接调 src/index.ts）', () => {
    const content = generateServiceFile(9689)
    expect(content).toContain('src/cli/index.ts')
    // 不能出现 "src/index.ts" 这种直接入口（会被 src/cli/index.ts 误匹配，所以用更严格的边界）
    expect(content).not.toMatch(/(?<!cli\/)src\/index\.ts/)
  })

  it('不设置 Environment=PORT（端口由 --port 参数控制）', () => {
    const content = generateServiceFile(9689)
    expect(content).not.toMatch(/^Environment=PORT=/m)
  })

  it('不把安装调用者的 PATH 快照写入 unit', () => {
    const content = generateServiceFile(9689)
    expect(content).not.toMatch(/^Environment=PATH=/m)
    expect(content).not.toContain(process.env.PATH ?? '')
  })

  it('正确引用并转义包含空格、引号、反斜杠和 systemd specifier 的路径', () => {
    const content = generateServiceFile(9689, {
      cwd: '/opt/Bee Code%/daemon',
      home: '/home/test user%/with"quote\\tail',
      nodeExecPath: '/opt/Node 24%/bin/node',
      user: 'test-user',
    })

    expect(content).toContain('WorkingDirectory=/opt/Bee Code%%/daemon')
    expect(content).toContain('Environment="HOME=/home/test user%%/with\\"quote\\\\tail"')
    expect(content).toContain(
      'ExecStart="/opt/Node 24%%/bin/node" "/opt/Bee Code%%/daemon/node_modules/tsx/dist/cli.mjs" "/opt/Bee Code%%/daemon/src/cli/index.ts" "daemon" "run" "--port" "9689"',
    )
  })

  it('不同端口被正确写入 ExecStart', () => {
    expect(generateServiceFile(9628)).toContain('"--port" "9628"')
    expect(generateServiceFile(9689)).toContain('"--port" "9689"')
  })

  it('保留关键 systemd 进程管理配置', () => {
    const content = generateServiceFile(9689)
    expect(content).toMatch(/^Restart=always$/m)
    expect(content).toMatch(/^KillMode=control-group$/m)
    expect(content).toMatch(/^KillSignal=SIGTERM$/m)
    expect(content).toMatch(/^Type=simple$/m)
  })

  it('配置资源限制防止异常子进程拖垮系统', () => {
    const content = generateServiceFile(9689)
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
      const content = generateServiceFile(9689)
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
    const content = generateServiceFile(9689)
    expect(content).toMatch(/^Environment=BEECODEAI_IDLE_TIMEOUT_MS=3600000$/m)
  })

  it('显式落地资源监控采样间隔为 5s（不依赖代码隐性默认）', () => {
    const content = generateServiceFile(9689)
    expect(content).toMatch(/^Environment=BEECODEAI_RESOURCE_MONITOR_INTERVAL_MS=5000$/m)
  })

  it('WorkingDirectory 来自当前 cwd', () => {
    const content = generateServiceFile(9689)
    expect(content).toContain(`WorkingDirectory=${process.cwd()}`)
  })

  it('生成完整的 systemd unit 框架', () => {
    const content = generateServiceFile(9689)
    expect(content).toContain('[Unit]')
    expect(content).toContain('[Service]')
    expect(content).toContain('[Install]')
    expect(content).toContain('WantedBy=multi-user.target')
  })
})
