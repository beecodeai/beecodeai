@echo off
setlocal
rem Usage (session 1 scheduled task /IT): run.cmd t4 ^| t5
rem Required env: BEECODEAI_EMAIL, BEECODEAI_PASSWORD (t4 also BEECODEAI_CONFIG_CODE)
rem Optional env: BEECODEAI_SERVER_URL, BEECODEAI_APP_EXE, WINOP_OUT, WINOP_TITLE_RE, PYTHONPATH
set PHASE=%~1
if "%PHASE%"=="" set PHASE=t4
if "%WINOP_OUT%"=="" set WINOP_OUT=%~dp0out\%PHASE%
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
  --config-code "%BEECODEAI_CONFIG_CODE%"
echo EXIT=%ERRORLEVEL%
exit /b %ERRORLEVEL%
