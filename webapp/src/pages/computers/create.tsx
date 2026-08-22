import { Loader2 } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, FormField, Input } from '@/components/ui'
import { isSdkError } from '@/lib/sdk'
import { useComputerStore } from '@/services/computer-store'

export interface ComputerCreateState {
  justCreated: boolean
}

/** 创建电脑：成功后直接落到详情页，由详情页承接安装指引 */
export function ComputerCreate() {
  const navigate = useNavigate()
  const createComputer = useComputerStore((state) => state.createComputer)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)

  async function submit() {
    const trimmed = name.trim()
    if (!trimmed || saving) return
    setSaving(true)
    try {
      const created = await createComputer(trimmed)
      toast.success('电脑已创建，按指引在电脑上完成安装')
      navigate(`/computers/${created.id}`, {
        replace: true,
        state: { justCreated: true } satisfies ComputerCreateState,
      })
    } catch (error) {
      // 重名是预期业务状态，不作为异常噪音上报；其余错误可能含英文/内部术语，
      // 不上界面，以 Error 实体作为首参记录，让全局诊断拦截器完整保留 message 与调用栈
      if (isSdkError(error) && error.code === 'ObjectAlreadyExists') {
        toast.error('已存在同名的电脑，换一个显示名称再试')
      } else {
        console.error(error)
        toast.error('创建失败，请稍后再试')
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <PageLayout>
      <PageHeader title="添加电脑" backButton="/computers" />
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <FormField label="显示名称" required>
            <Input
              aria-label="显示名称"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：工作站"
              autoComplete="off"
            />
          </FormField>
        </div>
        <p className="px-4 py-3 text-xs text-muted-foreground">
          创建后会进入电脑详情页，那里有安装指引；之后可随时回来重新安装。
        </p>
      </div>
      <PageFooter>
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          disabled={!name.trim() || saving}
          onClick={() => void submit()}
        >
          {saving && <Loader2 size={16} className="mr-1.5 animate-spin" />}
          创建
        </Button>
      </PageFooter>
    </PageLayout>
  )
}
