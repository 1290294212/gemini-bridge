@echo off
setlocal
set "bridge_app="
if /I "%~1"=="--app" set "bridge_app=%~2"
if not defined bridge_app for %%I in ("%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe" "%ProgramFiles%\Antigravity\Antigravity.exe" "%ProgramFiles(x86)%\Antigravity\Antigravity.exe") do if not defined bridge_app if exist "%%~I" set "bridge_app=%%~I"
if not defined bridge_app for %%K in (HKCU HKLM) do for /f "tokens=2,*" %%T in ('reg query "%%K\Software\Microsoft\Windows\CurrentVersion\App Paths\Antigravity.exe" /ve 2^>nul') do if /I "%%T"=="REG_SZ" if exist "%%U" if not defined bridge_app set "bridge_app=%%U"
if defined bridge_app goto bundled
where node.exe >nul 2>&1
if errorlevel 1 goto missing
node.exe "%~dp0scripts\install.mjs" %*
goto done
:bundled
set ELECTRON_RUN_AS_NODE=1
if /I "%~1"=="--app" goto explicit
"%bridge_app%" "%~dp0scripts\install.mjs" --app "%bridge_app%" %*
goto done
:explicit
"%bridge_app%" "%~dp0scripts\install.mjs" %*
goto done
:missing
echo Antigravity App was not found. Install it first or pass --app followed by its executable path.
if "%~1"=="" pause
exit /b 1
:done
set "bridge_exit=%errorlevel%"
if "%~1"=="" pause
exit /b %bridge_exit%
