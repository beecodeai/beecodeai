import { FormField, Textarea } from '@/components/ui'

type SetupSource = 'repo_file' | 'database'
type SetupKind = 'init' | 'workdir-cache'

interface RepoSetupFieldProps {
  kind: SetupKind
  label: string
  filePath: string
  source: SetupSource
  value: string
  onSourceChange: (source: SetupSource) => void
  onValueChange: (value: string) => void
}

export function RepoSetupField({
  kind,
  label,
  filePath,
  source,
  value,
  onSourceChange,
  onValueChange,
}: RepoSetupFieldProps) {
  return (
    <FormField label={label}>
      <div className="space-y-2">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name={`${filePath}-source`}
            checked={source === 'repo_file'}
            onChange={() => onSourceChange('repo_file')}
          />
          使用仓库文件 <code className="text-xs text-muted-foreground">{filePath}</code>
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name={`${filePath}-source`}
            checked={source === 'database'}
            onChange={() => onSourceChange('database')}
          />
          使用 Repo 配置
        </label>
        {source === 'database' && (
          <Textarea
            value={value}
            onChange={(event) => onValueChange(event.target.value)}
            placeholder={`${filePath} 内容`}
            autoHeight
            className="font-mono text-xs"
          />
        )}
        {kind === 'init' ? <InitScriptHelp /> : <WorkdirCacheHelp />}
      </div>
    </FormField>
  )
}

function InitScriptHelp() {
  return (
    <details className="rounded border border-border px-3 py-2 text-xs text-muted-foreground">
      <summary className="cursor-pointer text-foreground">如何写 init.sh</summary>
      <div className="mt-2 space-y-2 leading-relaxed">
        <p>
          开启「允许执行 Repo setup」后，脚本在仓库 clone 根目录以登录 shell（Linux bash / macOS
          zsh）执行，限时 120 秒。Linux/macOS 执行；Windows 只拉取源码，不执行。
        </p>
        <p>
          脚本继承 Worker 的用户登录环境，但不注入 BeeCodeAI 部署配置或任务身份；建议以{' '}
          <code>set -euo pipefail</code> 开头。
        </p>
        <pre className="overflow-x-auto rounded bg-muted p-2 font-mono text-[11px] text-foreground">
          <code>{`#!/usr/bin/env bash
set -euo pipefail
npm ci`}</code>
        </pre>
        <p>
          Repo 配置保存时只检查非空；登录 shell 语法和实际命令会在创建新 workdir
          时才执行并报告结果。仓库文件由登录 shell 读取，不要求 executable bit。
        </p>
      </div>
    </details>
  )
}

function WorkdirCacheHelp() {
  return (
    <details className="rounded border border-border px-3 py-2 text-xs text-muted-foreground">
      <summary className="cursor-pointer text-foreground">如何写 Workdir Cache</summary>
      <div className="mt-2 space-y-2 leading-relaxed">
        <p>
          每个 entry 缓存一组可复用输出：cwd 相对仓库根；command 和 inputCommands 在 cwd
          执行；inputs 和 outputs 相对 cwd，命中后复制 outputs 到新 workdir。 Linux 与 macOS
          正常支持；Windows 不启用 Workdir Cache。
        </p>
        <pre className="overflow-x-auto rounded bg-muted p-2 font-mono text-[11px] text-foreground">
          <code>{`{
  "version": 1,
  "entries": [{
    "id": "node", "cwd": "app", "command": "npm ci",
    "inputs": ["package.json", "package-lock.json"],
    "inputCommands": ["node --version"], "outputs": ["node_modules"]
  }]
}`}</code>
        </pre>
        <p>
          <code>id、cwd、command、inputs、outputs</code> 必填；<code>inputCommands</code> 可省略。id
          使用安全 slug；路径不能使用绝对路径、<code>..</code> 或 glob。
        </p>
        <p>
          inputs 文件内容和 inputCommands 的命令原文与 stdout 都决定 cache
          是否重建。所有会影响构建输出的登录环境输入都必须显式声明，例如 <code>node --version</code>
          ；漏写属于配置错误，会复用不匹配的输出。
        </p>
        <p>
          保存时校验 JSON、版本、字段类型、重复
          id/路径和路径安全性。cwd、输入文件、命令和输出目录是否真实可用，要在创建新 workdir
          时才验证；失败会提示 warning 并使用未 hydrate Cache 的 workdir。
        </p>
      </div>
    </details>
  )
}
