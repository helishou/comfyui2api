@echo off
rem comfyui2api 手动启动（不开 ComfyUI 时用）
rem 双击即可：隐藏窗口起服务，日志在 %USERPROFILE%\.comfyui2api\engine-console.log
rem ENGINE_HOME 用脚本所在目录，仓库整体搬位置也不用改这里

set ENGINE_HOME=%~dp0
if "%ENGINE_HOME:~-1%"=="\" set ENGINE_HOME=%ENGINE_HOME:~0,-1%
set PORT=8300

if not exist "%ENGINE_HOME%\dist\cli\serve.js" (
  echo [comfyui2api] 没有构建产物，先执行：cd /d "%ENGINE_HOME%" ^&^& npm run build
  pause
  exit /b 1
)

start "comfyui2api" /B node "%ENGINE_HOME%\dist\cli\serve.js" serve --port %PORT%
echo [comfyui2api] 已启动：http://127.0.0.1:%PORT%/
echo 停止：执行 stop-engine.bat
