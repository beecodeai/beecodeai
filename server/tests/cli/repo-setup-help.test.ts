import { describe, expect, it } from 'vitest'
import { REPO_SETUP_HELP } from '../../src/cli/commands/repo.js'

describe('Repo setup CLI help', () => {
  it('说明来源选择、保存期校验、运行期验证和不新增命令的配置方式', () => {
    expect(REPO_SETUP_HELP).toContain('--init-sh-file')
    expect(REPO_SETUP_HELP).toContain('--workdir-cache-json-file')
    expect(REPO_SETUP_HELP).toContain('--clear-init-sh')
    expect(REPO_SETUP_HELP).toContain('--clear-workdir-cache-json')
    expect(REPO_SETUP_HELP).toContain('"version": 1')
    expect(REPO_SETUP_HELP).toContain('保存时')
    expect(REPO_SETUP_HELP).toContain('cwd 相对仓库根')
    expect(REPO_SETUP_HELP).toContain('inputs、outputs 相对 cwd')
    expect(REPO_SETUP_HELP).toContain('inputs 文件内容和 inputCommands 的命令原文与 stdout')
    expect(REPO_SETUP_HELP).toContain('命中后复制 outputs 到新 workdir')
    expect(REPO_SETUP_HELP).toContain('创建新 workdir 时')
  })
})
