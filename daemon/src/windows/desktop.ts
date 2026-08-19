import { spawn } from 'node:child_process'

export const WINDOWS_DESKTOP_SCRIPT = String.raw`
param([string]$DaemonExecutable)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object Windows.Forms.Form
$form.Text = 'BeeCodeAI'
$form.Size = New-Object Drawing.Size(620, 430)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false

$title = New-Object Windows.Forms.Label
$title.Text = 'BeeCodeAI Daemon'
$title.Font = New-Object Drawing.Font('Segoe UI', 18, [Drawing.FontStyle]::Bold)
$title.Location = New-Object Drawing.Point(28, 22)
$title.AutoSize = $true
$form.Controls.Add($title)

$status = New-Object Windows.Forms.Label
$status.Text = '正在读取状态…'
$status.Location = New-Object Drawing.Point(32, 70)
$status.AutoSize = $true
$form.Controls.Add($status)

function Add-Field([string]$caption, [int]$y, [string]$value) {
  $label = New-Object Windows.Forms.Label
  $label.Text = $caption
  $label.Location = New-Object Drawing.Point(32, $y)
  $label.AutoSize = $true
  $form.Controls.Add($label)
  $box = New-Object Windows.Forms.TextBox
  $box.Text = $value
  $box.Location = New-Object Drawing.Point(150, ($y - 4))
  $box.Size = New-Object Drawing.Size(420, 25)
  $form.Controls.Add($box)
  return $box
}

$configPath = Join-Path $env:USERPROFILE '.beecodeai-v6\daemon-config.json'
$serverUrl = ''
$computerId = ''
if (Test-Path -LiteralPath $configPath) {
  try {
    $config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
    $serverUrl = [string]$config.serverUrl
    $computerId = [string]$config.computerId
  } catch { }
}
$serverBox = Add-Field 'Server URL' 120 $serverUrl
$computerBox = Add-Field 'Computer ID' 165 $computerId

$output = New-Object Windows.Forms.TextBox
$output.Multiline = $true
$output.ReadOnly = $true
$output.ScrollBars = 'Vertical'
$output.Location = New-Object Drawing.Point(32, 215)
$output.Size = New-Object Drawing.Size(538, 110)
$form.Controls.Add($output)

function Invoke-Daemon([string[]]$Arguments) {
  $result = & $DaemonExecutable @Arguments 2>&1 | Out-String
  $output.Text = $result
  $status.Text = if ($LASTEXITCODE -eq 0) { 'Daemon 操作完成' } else { 'Daemon 操作失败' }
}

$save = New-Object Windows.Forms.Button
$save.Text = '保存并重启'
$save.Location = New-Object Drawing.Point(32, 345)
$save.Size = New-Object Drawing.Size(120, 32)
$save.Add_Click({ Invoke-Daemon @('daemon', 'install', '--server-url', $serverBox.Text, '--computer-id', $computerBox.Text) })
$form.Controls.Add($save)

$restart = New-Object Windows.Forms.Button
$restart.Text = '重启 Daemon'
$restart.Location = New-Object Drawing.Point(166, 345)
$restart.Size = New-Object Drawing.Size(120, 32)
$restart.Add_Click({ Invoke-Daemon @('daemon', 'restart') })
$form.Controls.Add($restart)

$logs = New-Object Windows.Forms.Button
$logs.Text = '打开日志'
$logs.Location = New-Object Drawing.Point(300, 345)
$logs.Size = New-Object Drawing.Size(100, 32)
$logs.Add_Click({ Start-Process notepad.exe (Join-Path $env:LOCALAPPDATA 'BeeCodeAI\logs\daemon.log') })
$form.Controls.Add($logs)

$quit = New-Object Windows.Forms.Button
$quit.Text = '彻底退出'
$quit.Location = New-Object Drawing.Point(470, 345)
$quit.Size = New-Object Drawing.Size(100, 32)
$quit.Add_Click({
  Invoke-Daemon @('daemon', 'stop')
  $form.Close()
})
$form.Controls.Add($quit)

$notify = New-Object Windows.Forms.NotifyIcon
$notify.Icon = [Drawing.SystemIcons]::Application
$notify.Text = 'BeeCodeAI'
$notify.Visible = $true
$menu = New-Object Windows.Forms.ContextMenuStrip
$open = $menu.Items.Add('打开')
$open.Add_Click({ $form.Show(); $form.WindowState = 'Normal' })
$exit = $menu.Items.Add('退出')
$exit.Add_Click({ $notify.Visible = $false; $form.Close() })
$notify.ContextMenuStrip = $menu
$form.Add_FormClosing({ if ($_.CloseReason -eq 'UserClosing') { $_.Cancel = $true; $form.Hide() } })
$form.Add_Shown({ Invoke-Daemon @('daemon', 'status') })
[Windows.Forms.Application]::Run($form)
`

export async function runWindowsDesktop(executablePath: string): Promise<number> {
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-Sta',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      WINDOWS_DESKTOP_SCRIPT,
      '-DaemonExecutable',
      executablePath,
    ],
    { stdio: 'inherit', windowsHide: true },
  )
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => resolve(code ?? 1))
  })
}
