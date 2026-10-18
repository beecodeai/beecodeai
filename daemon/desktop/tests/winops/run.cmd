@echo off
setlocal
rem Usage (session 1 scheduled task /IT): run.cmd t4 ^| t5 ^| all
rem Required env: BEECODEAI_EMAIL, BEECODEAI_PASSWORD (t4 also BEECODEAI_CONFIG_CODE; t5/all also WINOP_PDF_MODE)
rem Optional env: BEECODEAI_SERVER_URL, BEECODEAI_APP_EXE, WINOP_OUT, WINOP_TITLE_RE, WINOP_PDF_MODE, BEECODEAI_DESKTOP_HARNESS_SAVE_DIR, WINOP_BUILD_ID, PYTHONPATH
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
if "%WINOP_TITLE_RE%"=="" set WINOP_TITLE_RE=BeeCodeAI t4gui
powershell -NoProfile -Command "Get-Process beecodeai-desktop -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '%BEECODEAI_APP_EXE%' } | Stop-Process -Force" >nul 2>&1
timeout /t 2 /nobreak >nul
set WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--force-renderer-accessibility
start "" "%BEECODEAI_APP_EXE%"
timeout /t 16 /nobreak >nul
python "%~dp0acceptance.py" --phase %PHASE% --out "%WINOP_OUT%" ^
  --title-re "%WINOP_TITLE_RE%" ^
  --build-id "%WINOP_BUILD_ID%" ^
  --app-exe "%BEECODEAI_APP_EXE%" ^
  --server-url "%BEECODEAI_SERVER_URL%" ^
  --email "%BEECODEAI_EMAIL%" --password "%BEECODEAI_PASSWORD%" ^
  --config-code "%BEECODEAI_CONFIG_CODE%" ^
  %PDF_ARG%
echo EXIT=%ERRORLEVEL%
exit /b %ERRORLEVEL%
