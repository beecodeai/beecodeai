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
    <header class="header"><div class="brand"><span class="brand-mark">✦</span><span>BEE CODE AI</span></div><span class="edition">DESKTOP</span></header>
    <section class="status-card" aria-live="polite">
      <div class="status-heading"><span class="status-dot" id="status-dot"></span><span>Daemon</span></div>
      <strong id="status">正在读取状态…</strong>
      <p id="server-status">正在检查 Server 连接…</p>
    </section>
    <section class="panel">
      <span class="section-kicker">连接配置</span>
      <h1>连接你的工作区</h1>
      <p class="intro">配置保存后会立即重启 Daemon。Server 暂时不可用时，Daemon 会在后台自动重试。</p>
      <label>Server URL<input id="server" autocomplete="url" placeholder="例如：http://127.0.0.1:9630" /></label>
      <label>Computer ID<input id="computer" inputmode="numeric" placeholder="请输入 Computer ID" /></label>
    </section>
    <section class="feedback" id="feedback" hidden aria-live="polite"></section>
    <details class="error-details" id="error-details" hidden><summary>查看详细错误</summary><pre id="error"></pre></details>
    <div class="actions">
      <button class="primary" id="save" type="button">保存并重启</button>
      <button class="secondary" id="restart" type="button">重启 Daemon</button>
      <button class="secondary" id="logs" type="button">打开日志</button>
    </div>
    <footer class="danger-zone"><div><strong>停止 BeeCodeAI</strong><span>停止后台 Daemon，并关闭登录后自动启动。</span></div><button class="danger" id="quit" type="button">彻底退出</button></footer>
  </main>`

const byId = <T extends HTMLElement>(id: string) => document.querySelector<T>(`#${id}`)!
const errorBox = byId<HTMLPreElement>('error')
const errorDetails = byId<HTMLDetailsElement>('error-details')
const feedback = byId<HTMLElement>('feedback')
const statusText = byId<HTMLElement>('status')
const statusDot = byId<HTMLElement>('status-dot')
const serverStatus = byId<HTMLElement>('server-status')
const serverInput = byId<HTMLInputElement>('server')
const computerInput = byId<HTMLInputElement>('computer')

let configLoaded = false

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

async function refresh(syncConfig = false) {
  try {
    const value = await invoke<UiStatus>('status')
    const daemon = value.output
      ? JSON.parse(value.output) as { health?: boolean; taskState?: string }
      : {}
    const healthy = daemon.health === true
    statusText.textContent = !value.configured
      ? '需要配置'
      : healthy ? '运行中' : daemon.taskState === 'Running' ? '启动中' : '已停止'
    statusDot.className = `status-dot ${!value.configured ? 'neutral' : healthy ? 'healthy' : 'stopped'}`
    serverStatus.textContent = !value.configured
      ? '完成配置后，Daemon 才会连接 Server。'
      : value.register_state === 'registered'
        ? 'Server 已连接'
        : 'Server 未连接，Daemon 会自动重试。'
    serverStatus.className = value.register_state === 'registered' ? 'connected' : 'retrying'
    if (!configLoaded || syncConfig) {
      serverInput.value = value.server_url ?? ''
      computerInput.value = value.computer_id ? String(value.computer_id) : ''
      configLoaded = true
    }
    if (value.startup_error) showError(value.startup_error)
  } catch (error) {
    showError(error)
  }
}

let busy = false
async function withBusy(progress: string, action: () => Promise<void>) {
  if (busy) return
  busy = true
  clearFeedback()
  statusText.textContent = progress
  statusDot.className = 'status-dot working'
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
      serverUrl: serverInput.value,
      computerId: computerInput.value,
    })
    await refresh(true)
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
window.setInterval(() => { if (!busy) void refresh() }, 4000)
