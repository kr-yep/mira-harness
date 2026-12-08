@echo off
setlocal
chcp 65001 >nul
set "MIRA_NODE=%LOCALAPPDATA%\pi-node\current\node.exe"
if not exist "%MIRA_NODE%" (
  echo Pi Node was not found. Please check your Pi installation.
  pause
  exit /b 1
)
set "MIRA_PROFILE=%~1"
set "MIRA_ACTION=%~2"
if "%MIRA_PROFILE:~0,2%"=="--" (
  set "MIRA_ACTION=%MIRA_PROFILE%"
  set "MIRA_PROFILE="
)
if not defined MIRA_PROFILE set "MIRA_PROFILE=%MIRA_MANUAL_PROFILE%"
if not defined MIRA_PROFILE if exist "%~dp0.runtime\manual-host.json" set "MIRA_PROFILE=%~dp0.runtime\manual-host.json"
if not defined MIRA_PROFILE (
  if exist "%~dp0..\mira-daily-use\manual-host.json" (
    set "MIRA_PROFILE=%~dp0..\mira-daily-use\manual-host.json"
  ) else (
    set "MIRA_PROFILE=%~dp0..\..\..\work\mira-daily-use\manual-host.json"
  )
)
if not exist "%MIRA_PROFILE%" (
  echo Manual host profile was not found. Pass its path as the first argument or set MIRA_MANUAL_PROFILE.
  pause
  exit /b 1
)
echo Host profile: "%MIRA_PROFILE%"
"%MIRA_NODE%" --experimental-strip-types "%~dp0scripts\manual-host.mjs" "%MIRA_PROFILE%" "%MIRA_ACTION%"
if errorlevel 1 pause
endlocal
