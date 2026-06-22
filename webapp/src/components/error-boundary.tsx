import { Component, type ReactNode } from 'react'
import { reportError } from '@/utils/app-diagnostics.js'

interface Props {
  children: ReactNode
}

interface State {
  hasError: boolean
  error: Error | null
  childrenKey: number
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, error: null, childrenKey: 0 }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    // 将完整错误信息（含 componentStack）上报到诊断系统
    reportError('error-boundary', error, errorInfo.componentStack ?? undefined)
  }

  handleReload = () => {
    this.setState({ hasError: false, error: null, childrenKey: this.state.childrenKey + 1 })
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex flex-col items-center justify-center h-full gap-4 px-6">
          <h1 className="text-xl font-bold">出错了</h1>
          <p className="text-muted-foreground text-center">
            {this.state.error?.message || '发生了未知错误'}
          </p>
          <button
            type="button"
            onClick={this.handleReload}
            className="px-4 py-2 bg-primary text-primary-foreground rounded-lg text-sm font-medium"
          >
            重新加载
          </button>
        </div>
      )
    }

    return (
      <div key={this.state.childrenKey} className="h-full">
        {this.props.children}
      </div>
    )
  }
}
