@echo off
REM validate-business.cmd — Windows wrapper. Runs the .ts via Bun (or Node 22+ as fallback).
REM Cross-platform: this file is for Windows native (cmd.exe / PowerShell).

where /q bun
if %ERRORLEVEL% EQU 0 (
  bun "--env-file=%~dp0..\..\_shared\boot\no-env.txt" "--config=%~dp0..\..\_shared\boot\bunfig.toml" "--preload=%~dp0..\..\_shared\boot\boot.ts" "%~dp0validate-business.ts" %*
  exit /b
)

where /q node
if %ERRORLEVEL% EQU 0 (
  node --experimental-strip-types --no-warnings "%~dp0validate-business.ts" %*
  exit /b
)

echo [validate-business] FAIL: neither 'bun' nor 'node' found on PATH. >&2
echo Install Bun: powershell -c "irm bun.sh/install.ps1 ^| iex" >&2
exit /b 4
