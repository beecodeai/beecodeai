import { FormField, Textarea } from '@/components/ui'

type SetupSource = 'repo_file' | 'database'

interface RepoSetupFieldProps {
  label: string
  filePath: string
  source: SetupSource
  value: string
  onSourceChange: (source: SetupSource) => void
  onValueChange: (value: string) => void
}

export function RepoSetupField({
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
      </div>
    </FormField>
  )
}
