interface FormFieldProps {
  label: string
  required?: boolean
  /** 标题行右侧动作（例如「复制」）；不传时保持原有标题行布局。 */
  action?: React.ReactNode
  children: React.ReactNode
}

export function FormField({ label, required, action, children }: FormFieldProps) {
  const labelNode = (
    <>
      {label}
      {required && <span className="text-destructive ml-0.5">*</span>}
    </>
  )
  return (
    <div className="px-4 py-3">
      {action ? (
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">{labelNode}</span>
          {action}
        </div>
      ) : (
        <div className="block text-xs text-muted-foreground mb-2">{labelNode}</div>
      )}
      {children}
    </div>
  )
}
