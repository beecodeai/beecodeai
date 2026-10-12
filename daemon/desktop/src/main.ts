import { invoke } from '@tauri-apps/api/core'
import './style.css'

type UiStatus = {
  configured: boolean
  server_url: string | null
  computer_id: number | null
  output: string
  register_state: string | null
  startup_error: string | null
}

const app = document.querySelector<HTMLDivElement>('#app')!
app.innerHTML = `
  <main class="shell">
    <header class="header"><div class="brand"><span class="brand-mark">✦</span><span>BEE CODE AI</span></div></header>
    <section class="status-card" aria-live="polite">
      <div class="status-heading">Daemon 状态</div>
      <strong id="status">正在读取状态…</strong>
      <p id="server-status">正在检查 Server 连接…</p>
    </section>
    <section class="panel">
      <div class="section-title"><span class="section-kicker">配置</span></div>
      <div id="current-config" hidden>
        <label>当前 Server URL<output id="server"></output></label>
        <label>当前 Computer ID<output id="computer"></output></label>
      </div>
      <label>安装配置<input id="install-config" autocomplete="off" spellcheck="false" placeholder="粘贴 beecodeai_ 开头的安装配置" /></label>
    </section>
    <section class="feedback" id="feedback" hidden aria-live="polite"></section>
    <details class="error-details" id="error-details" hidden><summary>查看详细错误</summary><pre id="error"></pre></details>
    <div class="actions">
      <button class="primary" id="save" type="button">保存并重启</button>
      <button class="secondary" id="restart" type="button">重启 Daemon</button>
      <button class="secondary" id="logs" type="button">打开日志</button>
    </div>
    <footer class="danger-zone"><span>停止后台 Daemon 并关闭登录自启</span><button class="danger" id="quit" type="button">彻底退出</button></footer>
  </main>`

const byId = <T extends HTMLElement>(id: string) => document.querySelector<T>(`#${id}`)!
const errorBox = byId<HTMLPreElement>('error')
const errorDetails = byId<HTMLDetailsElement>('error-details')
const feedback = byId<HTMLElement>('feedback')
const statusText = byId<HTMLElement>('status')
const serverStatus = byId<HTMLElement>('server-status')
const currentConfig = byId<HTMLElement>('current-config')
const serverOutput = byId<HTMLOutputElement>('server')
const computerOutput = byId<HTMLOutputElement>('computer')
const installConfigInput = byId<HTMLInputElement>('install-config')

function clearErrorDetails() {
  errorBox.textContent = ''
  errorDetails.hidden = true
  errorDetails.open = false
}

function clearFeedback() {
  feedback.textContent = ''
  feedback.className = 'feedback'
  feedback.hidden = true
  clearErrorDetails()
}

function showError(error: unknown) {
  errorBox.textContent = String(error)
  errorDetails.hidden = false
  feedback.textContent = '操作未完成，请检查输入或打开日志查看原因。'
  feedback.className = 'feedback error'
  feedback.hidden = false
}

function showFeedback(message: string, kind: 'success' | 'info' = 'success') {
  if (kind === 'success') clearErrorDetails()
  feedback.textContent = message
  feedback.className = `feedback ${kind}`
  feedback.hidden = false
}

let refreshing = false
async function refresh() {
  if (refreshing) return
  refreshing = true
  try {
    const value = await invoke<UiStatus>('status')
    const daemon = value.output
      ? JSON.parse(value.output) as { health?: boolean; taskState?: string }
      : {}
    const healthy = daemon.health === true
    statusText.textContent = !value.configured
      ? '需要配置'
      : healthy ? '运行中' : daemon.taskState === 'Running' ? '启动中' : '已停止'
    serverStatus.textContent = !value.configured
      ? '完成配置后，Daemon 才会连接 Server。'
      : value.register_state === 'registered'
        ? 'Server 已连接'
        : 'Server 未连接，Daemon 会自动重试。'
    serverStatus.className = value.register_state === 'registered' ? 'connected' : 'retrying'
    currentConfig.hidden = !value.configured
    serverOutput.value = value.server_url ?? ''
    computerOutput.value = value.computer_id ? String(value.computer_id) : ''
    if (value.startup_error) showError(value.startup_error)
  } catch (error) {
    showError(error)
  } finally {
    refreshing = false
  }
}

let busy = false
async function withBusy(progress: string, action: () => Promise<void>) {
  if (busy) return
  busy = true
  clearFeedback()
  statusText.textContent = progress
  showFeedback(progress, 'info')
  for (const id of ['save', 'restart', 'quit']) byId<HTMLButtonElement>(id).disabled = true
  try { await action() } finally {
    busy = false
    for (const id of ['save', 'restart', 'quit']) byId<HTMLButtonElement>(id).disabled = false
  }
}

byId<HTMLButtonElement>('save').onclick = () => withBusy('正在保存并重启…', async () => {
  try {
    await invoke('save_config', {
      daemonInstallConfig: installConfigInput.value.trim(),
    })
    installConfigInput.value = ''
    await refresh()
    showFeedback('配置已保存，Daemon 已重启。')
  } catch (error) { showError(error) }
})

byId<HTMLButtonElement>('restart').onclick = () => withBusy('正在重启 Daemon…', async () => {
  try { await invoke('restart_daemon'); await refresh(); showFeedback('Daemon 已重启。') } catch (error) { showError(error) }
})
byId<HTMLButtonElement>('logs').onclick = () => { void invoke('open_logs').catch(showError) }
byId<HTMLButtonElement>('quit').onclick = () => {
  if (!window.confirm('彻底退出会立即停止 Daemon、Agent 和 Runtime，并取消登录自启。确定退出吗？')) return
  void withBusy('正在停止 Daemon…', async () => {
    try { await invoke('quit_daemon') } catch (error) { showError(error) }
  })
}

void refresh()
window.setInterval(() => { if (!busy && !document.hidden) void refresh() }, 4000)
