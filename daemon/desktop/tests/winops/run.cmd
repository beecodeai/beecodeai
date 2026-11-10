@echo off
setlocal
rem Usage (session 1 scheduled task /IT): run.cmd t4 ^| t5 ^| all ^| llm
rem Required env: BEECODEAI_ACCOUNT, BEECODEAI_PASSWORD (t4 also BEECODEAI_CONFIG_CODE; t5/all also WINOP_PDF_MODE; llm also WINOP_SECRETS_FILE)
rem Optional env: BEECODEAI_SERVER_URL, BEECODEAI_APP_EXE, WINOP_OUT, WINOP_TITLE_RE, WINOP_PDF_MODE, BEECODEAI_DESKTOP_HARNESS_SAVE_DIR, WINOP_BUILD_ID, WINOP_ONLY, WINOP_DEPLOYMENT, WINOP_RUN_ENTRY, PYTHONPATH
rem llm：WINOP_SECRETS_FILE（0600 KEY=VALUE，含 WINOP_PROVIDER_API_KEY/BEECODEAI_PASSWORD/dsurl_*/dsmodel）
rem   在 app 启动后由 run.cmd 用 for /f 读入 env，读完立即删除；secret 不进 argv、app 不继承。
set PHASE=%~1
if "%PHASE%"=="" set PHASE=t4
if "%PHASE%"=="t5" if "%WINOP_PDF_MODE%"=="" set WINOP_MISSING=1
if "%PHASE%"=="all" if "%WINOP_PDF_MODE%"=="" set WINOP_MISSING=1
if defined WINOP_MISSING (
  echo WINOP_PDF_MODE entry^|harness is required for t5/all
  exit /b 2
)
rem Run A(entry) 与 Run B(harness) 分开跑：app 进程 env 在启动时固定，harness env 必须 start 前设好。
if "%WINOP_OUT%"=="" (
  if "%WINOP_PDF_MODE%"=="" (set "WINOP_OUT=%~dp0out\%PHASE%") else (set "WINOP_OUT=%~dp0out\%PHASE%-%WINOP_PDF_MODE%")
)
if "%WINOP_PDF_MODE%"=="harness" set "BEECODEAI_DESKTOP_HARNESS_SAVE_DIR=%WINOP_OUT%\pdf"
if "%WINOP_PDF_MODE%"=="entry" set "BEECODEAI_DESKTOP_HARNESS_SAVE_DIR="
set PDF_ARG=
if not "%WINOP_PDF_MODE%"=="" set PDF_ARG=--pdf-mode %WINOP_PDF_MODE%
if "%BEECODEAI_SERVER_URL%"=="" set BEECODEAI_SERVER_URL=http://127.0.0.1:39339
if "%BEECODEAI_APP_EXE%"=="" set BEECODEAI_APP_EXE=%LOCALAPPDATA%\BeeCodeAI-t4gui\beecodeai-desktop.exe
rem 艺爪编程T4GUI（\u 转义，避免 cmd 代码页把 UTF-8 中文读坏）
if "%WINOP_TITLE_RE%"=="" set WINOP_TITLE_RE=\u827a\u722a\u7f16\u7a0bT4GUI
powershell -NoProfile -Command "Get-Process beecodeai-desktop -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '%BEECODEAI_APP_EXE%' } | Stop-Process -Force" >nul 2>&1
timeout /t 2 /nobreak >nul
set WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--force-renderer-accessibility
start "" "%BEECODEAI_APP_EXE%"
rem 首次运行（新 WebView2 profile）窗口可能 40s+ 才出现；先等 30s，之后 acceptance.py 还会等到窗口。
timeout /t 30 /nobreak >nul
rem llm：app 已启动，此时才把 0600 secret 文件读进 driver env，读完即删（有别于上面的 app env）。
set ONLY_ARG=
if not "%WINOP_ONLY%"=="" set ONLY_ARG=--only %WINOP_ONLY%
if "%PHASE%"=="llm" (
  if "%WINOP_SECRETS_FILE%"=="" (
    echo WINOP_SECRETS_FILE is required for llm
    exit /b 2
  )
  for /f "usebackq tokens=1,* delims==" %%A in ("%WINOP_SECRETS_FILE%") do set "%%A=%%B"
  del /f /q "%WINOP_SECRETS_FILE%" >nul 2>&1
)
rem 部署代号与 HKCU Run 值名默认是 t4gui；其他部署由调用方显式传入，避免检查错实体。
set DEPLOY_ARG=
if not "%WINOP_DEPLOYMENT%"=="" set DEPLOY_ARG=--deployment "%WINOP_DEPLOYMENT%"
set RUN_ENTRY_ARG=
if not "%WINOP_RUN_ENTRY%"=="" set RUN_ENTRY_ARG=--run-entry "%WINOP_RUN_ENTRY%"
python "%~dp0acceptance.py" --phase %PHASE% --out "%WINOP_OUT%" ^
  --title-re "%WINOP_TITLE_RE%" ^
  --build-id "%WINOP_BUILD_ID%" ^
  %DEPLOY_ARG% ^
  %RUN_ENTRY_ARG% ^
  --app-exe "%BEECODEAI_APP_EXE%" ^
  --server-url "%BEECODEAI_SERVER_URL%" ^
  --account "%BEECODEAI_ACCOUNT%" ^
  --config-code "%BEECODEAI_CONFIG_CODE%" ^
  %ONLY_ARG% ^
  %PDF_ARG%
echo EXIT=%ERRORLEVEL%
exit /b %ERRORLEVEL%
