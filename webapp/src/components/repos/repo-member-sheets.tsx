/**
 * RepoMemberSheets — 代码库成员页的底部面板集合
 *
 * 单选/多选复用 PickerModal，移除确认用 Drawer。
 */

import { type PickerItem, PickerModal } from '@/components/picker-modal'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'

export function AddChooserSheet({
  visible,
  onPickMember,
  onPickAgent,
  onClose,
}: {
  visible: boolean
  onPickMember: () => void
  onPickAgent: () => void
  onClose: () => void
}) {
  const items: PickerItem[] = [
    { id: 'member', label: '添加成员', subtitle: '从团队成员中选择（可多选）' },
    { id: 'agent', label: '添加 Agent', subtitle: '选择要加入该代码库的 Agent' },
  ]
  return (
    <PickerModal
      visible={visible}
      title="添加"
      items={items}
      closeOnSelect={false}
      onSelect={(item) => {
        if (item.id === 'member') onPickMember()
        else onPickAgent()
      }}
      onClose={onClose}
    />
  )
}

export function MemberPickerSheet({
  visible,
  items,
  selectedIds,
  submitting,
  onToggle,
  onConfirm,
  onClose,
}: {
  visible: boolean
  items: PickerItem[]
  selectedIds: number[]
  submitting: boolean
  onToggle: (userId: number) => void
  onConfirm: () => void
  onClose: () => void
}) {
  return (
    <PickerModal
      visible={visible}
      title="添加成员"
      mode="multi"
      items={items}
      selectedIds={selectedIds}
      onToggle={(item) => {
        if (typeof item.id === 'number') onToggle(item.id)
      }}
      onConfirm={onConfirm}
      confirmLabel={submitting ? '添加中…' : `确认添加（${selectedIds.length}）`}
      confirmDisabled={submitting || selectedIds.length === 0}
      emptyText="全部团队成员已在代码库中"
      onClose={onClose}
    />
  )
}

export function AgentPickerSheet({
  visible,
  items,
  onSelect,
  onClose,
}: {
  visible: boolean
  items: PickerItem[]
  onSelect: (agentId: number) => void
  onClose: () => void
}) {
  return (
    <PickerModal
      visible={visible}
      title="添加 Agent"
      items={items}
      onSelect={(item) => {
        if (typeof item.id === 'number') onSelect(item.id)
      }}
      emptyText="没有可添加的 Agent"
      onClose={onClose}
    />
  )
}

export function OwnerPickerSheet({
  visible,
  items,
  selectedId,
  onSelect,
  onClose,
}: {
  visible: boolean
  items: PickerItem[]
  selectedId: number | null
  onSelect: (userId: number) => void
  onClose: () => void
}) {
  return (
    <PickerModal
      visible={visible}
      title="选择负责人"
      description="负责人只是一个标记，不参与权限；更换负责人不影响成员。"
      items={items}
      selectedId={selectedId}
      selectedLabel="当前"
      onSelect={(item) => {
        if (typeof item.id === 'number') onSelect(item.id)
      }}
      emptyText="没有可选择的用户"
      onClose={onClose}
    />
  )
}

export function RemoveConfirmSheet({
  visible,
  title,
  submitting,
  onConfirm,
  onClose,
}: {
  visible: boolean
  title: string
  submitting: boolean
  onConfirm: () => void
  onClose: () => void
}) {
  return (
    <Drawer
      open={visible}
      onOpenChange={(open) => {
        if (!open && !submitting) onClose()
      }}
    >
      <DrawerContent>
        <DrawerHeader className="text-left">
          <DrawerTitle>{title}</DrawerTitle>
          <DrawerDescription className="mt-2 leading-6">
            移除只删除代码库成员关系，不影响账号与 Agent 本身。
          </DrawerDescription>
        </DrawerHeader>
        <DrawerFooter>
          <Button variant="destructive" size="lg" onClick={onConfirm} disabled={submitting}>
            {submitting ? '移除中…' : '移除'}
          </Button>
          <Button variant="outline" size="lg" onClick={onClose} disabled={submitting}>
            取消
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
