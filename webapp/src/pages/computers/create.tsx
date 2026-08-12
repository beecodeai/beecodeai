import { useState } from 'react'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, Input } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { useComputerStore } from '@/services/computer-store'

export function ComputerCreate() {
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const result = useComputerStore((state) => state.creationResult)
  const create = useComputerStore((state) => state.createComputer)
  const { copy } = useClipboard()
  if (result)
    return (
      <PageLayout>
        <PageHeader title="安装电脑" backButton="/computers" />
        <div className="space-y-5 p-4">
          <p className="text-sm text-muted-foreground">
            在目标电脑执行以下安装命令。命令只在本次创建结果中展示。
          </p>
          <section>
            <h2 className="mb-2 text-sm font-medium">Computer ID</h2>
            <pre className="overflow-auto rounded-lg bg-muted p-3 text-xs">
              {result.computer_id}
            </pre>
            <Button
              className="mt-2"
              variant="outline"
              onClick={() => void copy(result.computer_id)}
            >
              复制 ID
            </Button>
          </section>
          <section>
            <h2 className="mb-2 text-sm font-medium">安装命令</h2>
            <pre className="overflow-auto whitespace-pre-wrap rounded-lg bg-muted p-3 text-xs">
              {result.install_command}
            </pre>
            <Button className="mt-2" onClick={() => void copy(result.install_command)}>
              复制安装命令
            </Button>
          </section>
        </div>
      </PageLayout>
    )
  async function submit() {
    if (!name.trim()) return
    setSaving(true)
    try {
      await create(name)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '创建失败')
    } finally {
      setSaving(false)
    }
  }
  return (
    <PageLayout>
      <PageHeader title="添加电脑" backButton />
      <div className="space-y-4 p-4">
        <label htmlFor="computer-name" className="text-sm font-medium">
          显示名称
        </label>
        <Input
          id="computer-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="例如：工作站"
        />
        <Button className="w-full" disabled={!name.trim() || saving} onClick={submit}>
          {saving ? '创建中…' : '创建并生成安装命令'}
        </Button>
      </div>
    </PageLayout>
  )
}
