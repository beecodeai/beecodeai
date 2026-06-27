/**
 * generateServiceFile 单元测试
 *
 * 验证 daemon install 生成的 systemd unit 文件满足统一部署约定：
 * - ExecStart 必须走 CLI 入口（src/cli/index.ts daemon run），不能直接调 src/index.ts
 * - 必须用项目内 node_modules/.bin/tsx 加载 TypeScript（CWD 无关，
 *   避免 `node --import tsx` 的 bare specifier 解析在非项目目录下失败）
 * - 端口通过 --port 命令行参数传递，不再用 Environment=PORT（冗余且易误解）
 */
import { describe, expect, it } from 'vitest'
import { generateServiceFile } from '../../src/cli/commands/daemon'

describe('generateServiceFile', () => {
  it('ExecStart 通过 cli daemon run 入口启动', () => {
    const content = generateServiceFile(9688)
    expect(content).toContain('src/cli/index.ts daemon run --port 9688')
  })

  it('使用项目内 node_modules/.bin/tsx 加载 TypeScript（CWD 无关）', () => {
    const content = generateServiceFile(9688)
    expect(content).toMatch(/node_modules\/\.bin\/tsx/)
    // 不能用 bare specifier `--import tsx`，否则在非项目目录下 Node 解析失败
    expect(content).not.toMatch(/--import\s+tsx/)
    // 不能用 npx（额外解析开销）
    expect(content).not.toMatch(/\bnpx\b/)
  })

  it('ExecStart 指向 src/cli/index.ts（不直接调 src/index.ts）', () => {
    const content = generateServiceFile(9688)
    expect(content).toContain('src/cli/index.ts')
    // 不能出现 "src/index.ts" 这种直接入口（会被 src/cli/index.ts 误匹配，所以用更严格的边界）
    expect(content).not.toMatch(/(?<!cli\/)src\/index\.ts/)
  })

  it('不设置 Environment=PORT（端口由 --port 参数控制）', () => {
    const content = generateServiceFile(9688)
    expect(content).not.toMatch(/^Environment=PORT=/m)
  })

  it('不同端口被正确写入 ExecStart', () => {
    expect(generateServiceFile(9628)).toContain('--port 9628')
    expect(generateServiceFile(9688)).toContain('--port 9688')
  })

  it('保留关键 systemd 进程管理配置', () => {
    const content = generateServiceFile(9688)
    expect(content).toMatch(/^Restart=always$/m)
    expect(content).toMatch(/^KillMode=control-group$/m)
    expect(content).toMatch(/^KillSignal=SIGTERM$/m)
    expect(content).toMatch(/^Type=simple$/m)
  })

  it('WorkingDirectory 来自当前 cwd', () => {
    const content = generateServiceFile(9688)
    expect(content).toMatch(/^WorkingDirectory=\/\S+/m)
  })

  it('生成完整的 systemd unit 框架', () => {
    const content = generateServiceFile(9688)
    expect(content).toContain('[Unit]')
    expect(content).toContain('[Service]')
    expect(content).toContain('[Install]')
    expect(content).toContain('WantedBy=multi-user.target')
  })
})
