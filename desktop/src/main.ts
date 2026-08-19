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
  <section class="shell">
    <div class="eyebrow">BEE CODE AI / DESKTOP</div>
    <h1>电脑 Daemon</h1>
    <p id="status">正在读取状态…</p>
    <label>Server URL<input id="server" autocomplete="url" /></label>
    <label>Computer ID<input id="computer" inputmode="numeric" /></label>
    <pre id="error" hidden></pre>
    <div class="actions">
      <button id="save">保存并重启</button>
      <button id="restart">重启 Daemon</button>
      <button id="logs">打开日志</button>
      <button class="danger" id="quit">彻底退出</button>
    </div>
  </section>`

const byId = <T extends HTMLElement>(id: string) => document.querySelector<T>(`#${id}`)!
const errorBox = byId<HTMLPreElement>('error')
function showError(error: unknown) {
  errorBox.textContent = String(error)
  errorBox.hidden = false
}
async function refresh() {
  try {
    const value = await invoke<UiStatus>('status')
    const daemon = value.output ? JSON.parse(value.output) as { active?: boolean; health?: boolean; taskState?: string } : {}
    byId('status').textContent = !value.configured
      ? '需要配置'
      : daemon.active && daemon.health
      ? value.register_state === 'registered'
        ? '运行中'
        : '启动中（Server 尚未注册）'
      : daemon.taskState === 'Running'
          ? '启动中'
          : '已停止'
    byId<HTMLInputElement>('server').value = value.server_url ?? ''
    byId<HTMLInputElement>('computer').value = value.computer_id ? String(value.computer_id) : ''
    errorBox.hidden = true
    if (value.startup_error) showError(value.startup_error)
  } catch (error) {
    showError(error)
  }
}
let busy = false
async function withBusy(action: () => Promise<void>) {
  if (busy) return
  busy = true
  byId<HTMLButtonElement>('save').disabled = true
  byId<HTMLButtonElement>('restart').disabled = true
  try {
    await action()
  } finally {
    busy = false
    byId<HTMLButtonElement>('save').disabled = false
    byId<HTMLButtonElement>('restart').disabled = false
  }
}
byId<HTMLButtonElement>('save').onclick = () => withBusy(async () => {
  try {
    await invoke('save_config', {
      serverUrl: byId<HTMLInputElement>('server').value,
      computerId: byId<HTMLInputElement>('computer').value,
    })
    await refresh()
  } catch (error) { showError(error) }
})
byId<HTMLButtonElement>('restart').onclick = async () => {
  await withBusy(async () => {
    try { await invoke('restart_daemon'); await refresh() } catch (error) { showError(error) }
  })
}
byId<HTMLButtonElement>('logs').onclick = () => { void invoke('open_logs').catch(showError) }
byId<HTMLButtonElement>('quit').onclick = async () => {
  if (!window.confirm('彻底退出会立即停止 Daemon、Agent 和 Runtime，并取消登录自启。确定退出吗？')) return
  try { await invoke('quit_daemon') } catch (error) { showError(error) }
}
void refresh()
