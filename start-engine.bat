@echo off
rem comfyui2api manual launcher (for when the canvas UI is not running).
rem Double-click to start hidden; log at %USERPROFILE%\.comfyui2api\engine-console.log
rem ENGINE_HOME = script dir, so moving the repo needs no edit here.
rem NOTE: keep this file pure ASCII. cmd.exe reads .bat as GBK here, and UTF-8
rem Chinese comments turn into garbage commands.

set ENGINE_HOME=%~dp0
if "%ENGINE_HOME:~-1%"=="\" set ENGINE_HOME=%ENGINE_HOME:~0,-1%
set PORT=8300
set NODE_FLAGS=

rem OpenCode Go free model "beam-free" is gated by exit IP: direct connections
rem from mainland China get 403 RegionError, so it has to go out through the
rem local proxy. Without a proxy the engine still works; only beam-free fails.
rem Override with COMFYUI2API_PROXY / COMFYUI2API_PROXY_PORT.
if not defined COMFYUI2API_PROXY_PORT set COMFYUI2API_PROXY_PORT=7897
if not defined COMFYUI2API_PROXY set COMFYUI2API_PROXY=http://127.0.0.1:%COMFYUI2API_PROXY_PORT%

netstat -ano | findstr /C:":%COMFYUI2API_PROXY_PORT% " >nul 2>&1
if not errorlevel 1 (
  set HTTPS_PROXY=%COMFYUI2API_PROXY%
  set HTTP_PROXY=%COMFYUI2API_PROXY%
  set NO_PROXY=127.0.0.1,localhost,::1
  set NODE_FLAGS=--use-env-proxy
  echo [comfyui2api] proxy %COMFYUI2API_PROXY% enabled ^(beam-free needs it^)
) else (
  echo [comfyui2api] no proxy on port %COMFYUI2API_PROXY_PORT%: direct mode, beam-free will be rejected
)

if not exist "%ENGINE_HOME%\dist\cli\serve.js" (
  echo [comfyui2api] dist not built. run: cd /d "%ENGINE_HOME%" ^&^& npm run build
  pause
  exit /b 1
)

rem ---- local-engine launch env ----
rem The COMFYUI2API_LAUNCH_* settings live in the User environment. Shells that
rem were started before those variables were set do not pass them on; without
rem them ComfyUI on-demand start silently disappears from this engine process.
rem serve-local.ps1 -UseUserEnvironment re-reads them from the User scope.
if exist "%ENGINE_HOME%\scripts\serve-local.ps1" (
  if defined NODE_FLAGS set "NODE_OPTIONS=--use-env-proxy"
  start "comfyui2api" /B powershell -NoProfile -ExecutionPolicy Bypass -File "%ENGINE_HOME%\scripts\serve-local.ps1" -UseUserEnvironment -Port %PORT%
) else (
  start "comfyui2api" /B node %NODE_FLAGS% "%ENGINE_HOME%\dist\cli\serve.js" serve --port %PORT%
)
echo [comfyui2api] started: http://127.0.0.1:%PORT%/
echo stop: run stop-engine.bat
