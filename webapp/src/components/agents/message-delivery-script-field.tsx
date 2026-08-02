import { FormField, Textarea } from '@/components/ui'

interface MessageDeliveryScriptFieldProps {
  value: string
  onChange: (value: string) => void
  showPlaceholder?: boolean
}

export function MessageDeliveryScriptField({
  value,
  onChange,
  showPlaceholder = false,
}: MessageDeliveryScriptFieldProps) {
  return (
    <FormField label="消息发送脚本" required>
      <Textarea
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={
          showPlaceholder
            ? 'await fetch("https://example.com/webhook", {\n  method: "POST",\n  headers: { "Content-Type": "application/json" },\n  body: JSON.stringify(message),\n})'
            : undefined
        }
        className="min-h-56 font-mono text-xs"
      />
      <p className="text-xs text-muted-foreground">
        评论中 @ 此 Agent 后执行。脚本可使用全局变量 message 和 fetch，并支持顶层 await。message
        包含 id、content、createdAt、taskId、taskTitle、repoId、authorId。
      </p>
    </FormField>
  )
}
