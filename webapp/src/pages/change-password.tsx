import { ArrowLeft, Eye, EyeOff } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { Button, Input } from '@/components/ui'
import { getClient } from '@/services/agent-client'

export function ChangePassword() {
  const navigate = useNavigate()
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [newPasswordVisible, setNewPasswordVisible] = useState(false)
  const [confirmPasswordVisible, setConfirmPasswordVisible] = useState(false)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  async function submit() {
    setError('')
    if (newPassword !== confirmPassword) return setError('密码不一致')
    const length = Array.from(newPassword).length
    if (length < 8 || length > 128) return setError('密码长度应为8～128个字符')
    const client = getClient()
    if (!client) return
    setSaving(true)
    try {
      await client.auth.changePassword({ currentPassword, newPassword })
      toast.success('密码已修改，其他设备保持登录')
      navigate(-1)
    } catch (cause) {
      const code = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : ''
      setError(
        code === 'CurrentPasswordIncorrect'
          ? '当前密码错误'
          : cause instanceof Error
            ? cause.message
            : '修改失败',
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <main className="min-h-full bg-muted">
      <header className="flex items-center gap-3 bg-background px-4 py-3">
        <button type="button" aria-label="返回" onClick={() => navigate(-1)}>
          <ArrowLeft />
        </button>
        <h1 className="text-lg font-semibold">修改密码</h1>
      </header>
      <div className="space-y-4 bg-background p-5">
        <Input
          type="password"
          value={currentPassword}
          onChange={(event) => setCurrentPassword(event.target.value)}
          placeholder="当前密码"
        />
        <div className="relative">
          <Input
            type={newPasswordVisible ? 'text' : 'password'}
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            placeholder="新密码"
            className="pr-12"
          />
          <button
            type="button"
            aria-label={newPasswordVisible ? '隐藏新密码' : '显示新密码'}
            className="absolute right-3 top-3 text-muted-foreground"
            onClick={() => setNewPasswordVisible((value) => !value)}
          >
            {newPasswordVisible ? <EyeOff size={18} /> : <Eye size={18} />}
          </button>
        </div>
        <div className="relative">
          <Input
            type={confirmPasswordVisible ? 'text' : 'password'}
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            placeholder="再次输入新密码"
            className="pr-12"
          />
          <button
            type="button"
            aria-label={confirmPasswordVisible ? '隐藏确认密码' : '显示确认密码'}
            className="absolute right-3 top-3 text-muted-foreground"
            onClick={() => setConfirmPasswordVisible((value) => !value)}
          >
            {confirmPasswordVisible ? <EyeOff size={18} /> : <Eye size={18} />}
          </button>
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <Button className="w-full" disabled={saving} onClick={() => void submit()}>
          {saving ? '保存中…' : '保存'}
        </Button>
      </div>
    </main>
  )
}
