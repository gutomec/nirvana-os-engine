@echo off
setlocal
where /q bun
if %ERRORLEVEL%==0 (
    bun "--env-file=%~dp0..\..\_shared\boot\no-env.txt" "--config=%~dp0..\..\_shared\boot\bunfig.toml" "--preload=%~dp0..\..\_shared\boot\boot.ts" "%~dp0audit-squads-score.ts" %*
    exit /b
)
where /q node
if %ERRORLEVEL%==0 (
    node --experimental-strip-types "%~dp0audit-squads-score.ts" %*
    exit /b
)
echo [audit-squads-score] Bun or Node 22+ required.
exit /b 4
