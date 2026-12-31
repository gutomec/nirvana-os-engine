@echo off
setlocal
where /q bun
if %ERRORLEVEL%==0 (
    bun "--env-file=%~dp0..\boot\no-env.txt" "--config=%~dp0..\boot\bunfig.toml" "--preload=%~dp0..\boot\boot.ts" "%~dp0init-project.ts" %*
    exit /b
)
where /q node
if %ERRORLEVEL%==0 (
    node --experimental-strip-types "%~dp0init-project.ts" %*
    exit /b
)
echo [init-project] Bun or Node 22+ required. Install: powershell -c "irm bun.sh/install.ps1 ^| iex"
exit /b 4
