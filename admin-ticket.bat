@echo off
rem =====================================================================
rem  admin-web ticket generator (runs standalone, no WeChat DevTools)
rem  Double-click: signs a ticket for the default super_admin openid
rem  and copies it to the clipboard.
rem  Other user:  admin-ticket.bat  SOME_OPENID
rem  Requires: node on PATH + docs\tcb_custom_login_key(env).json
rem  NOTE: keep this file pure ASCII and CRLF - cmd.exe mis-parses
rem        UTF-8 or LF-only batch files and exits without pause.
rem =====================================================================
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "DEFAULT_OPENID=o6GsCxuur-Rq8cI_97LsGpVCZLAk"
set "OPENID=%~1"
if "%OPENID%"=="" set "OPENID=%DEFAULT_OPENID%"

echo openid = %OPENID%
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] node not found. Install Node.js or add it to PATH.
  goto done
)

set "OUTFILE=%TEMP%\admin_ticket_latest.txt"
node scripts\make-admin-ticket.js %OPENID% > "%OUTFILE%" 2>&1
set "RC=%ERRORLEVEL%"
type "%OUTFILE%"

if not "%RC%"=="0" goto failed

powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-Content -LiteralPath '%OUTFILE%' | Where-Object { $_ -match '/@@/' } | Select-Object -First 1 | Set-Clipboard"
echo.
echo [OK] ticket copied to clipboard
echo Next: open admin-web, paste into the login box at bottom-left, sign in.
echo https://cloud1-d9gkbz6qaccc54044-1517488180.tcloudbaseapp.com/
goto done

:failed
echo.
echo [FAIL] exit code %RC% - see the message above

:done
echo.
pause
endlocal
exit /b 0
