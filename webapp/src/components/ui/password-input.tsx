import { Eye, EyeOff } from 'lucide-react'
import { useState } from 'react'
import { Input } from './input'

interface PasswordInputProps {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  error?: string
  disabled?: boolean
  className?: string
}

export function PasswordInput({
  id,
  label,
  value,
  onChange,
  placeholder,
  error,
  disabled,
  className,
}: PasswordInputProps) {
  const [visible, setVisible] = useState(false)
  return (
    <div className={className}>
      <label className="block text-sm font-medium" htmlFor={id}>
        {label}
      </label>
      <div className="relative mt-2">
        <Input
          id={id}
          className="pr-12"
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          error={error}
          disabled={disabled}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
        <button
          type="button"
          aria-label={visible ? `隐藏${label}` : `显示${label}`}
          className="absolute right-1 top-0 flex h-11 w-11 items-center justify-center rounded-md text-muted-foreground active:bg-muted"
          disabled={disabled}
          onClick={() => setVisible((current) => !current)}
        >
          {visible ? <EyeOff aria-hidden="true" size={20} /> : <Eye aria-hidden="true" size={20} />}
        </button>
      </div>
    </div>
  )
}
