@echo off
rem 停止 media-engine（按端口找 PID，不碰其他 node 进程）
set PORT=8300
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:":%PORT% .*LISTENING"') do (
  echo [media-engine] 停止 pid=%%p
  taskkill /F /PID %%p >nul 2>&1
)
echo [media-engine] 已处理 %PORT% 端口。
