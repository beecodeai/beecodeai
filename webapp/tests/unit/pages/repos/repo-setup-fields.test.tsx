import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { RepoSetupField } from '@/pages/repos/repo-setup-fields'

describe('RepoSetupField', () => {
  it('给 init.sh 作者展示执行环境、模板与保存后验证边界', () => {
    render(
      <RepoSetupField
        kind="init"
        label="init.sh 来源"
        filePath=".beecodeai/init.sh"
        source="database"
        value=""
        onSourceChange={() => {}}
        onValueChange={() => {}}
      />,
    )

    expect(screen.getByText('如何写 init.sh')).toBeInTheDocument()
    expect(screen.queryByText(/BEECODEAI_AGENT_ID/)).not.toBeInTheDocument()
    expect(screen.getByText(/不注入 BeeCodeAI 部署配置或任务身份/)).toBeInTheDocument()
    expect(screen.getAllByText(/set -euo pipefail/)).not.toHaveLength(0)
    expect(screen.getByText(/保存时只检查非空/)).toBeInTheDocument()
  })

  it('给 Workdir Cache 作者展示 v1 模板、格式校验和运行期验证边界', () => {
    render(
      <RepoSetupField
        kind="workdir-cache"
        label="Workdir Cache 来源"
        filePath=".beecodeai/workdir-cache.json"
        source="database"
        value=""
        onSourceChange={() => {}}
        onValueChange={() => {}}
      />,
    )

    expect(screen.getByText('如何写 Workdir Cache')).toBeInTheDocument()
    expect(screen.getByText(/"version": 1/)).toBeInTheDocument()
    expect(screen.getByText(/cwd 相对仓库根/)).toBeInTheDocument()
    expect(screen.getByText(/inputs 和 outputs 相对 cwd/)).toBeInTheDocument()
    expect(
      screen.getByText(/inputs 文件内容和 inputCommands 的命令原文与 stdout/),
    ).toBeInTheDocument()
    expect(screen.getByText(/命中后复制 outputs 到新 workdir/)).toBeInTheDocument()
    expect(screen.getByText(/创建新 workdir 时才验证/)).toBeInTheDocument()
  })
})
