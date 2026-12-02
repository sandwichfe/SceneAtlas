@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title 场景绘卷 · 本地服务

set "VPY=%~dp0.venv\Scripts\python.exe"

if not exist "%VPY%" (
  echo 还没有 Python 环境，先准备一下 ...
  echo.
  call "%~dp0setup.bat" nopause
  if not exist "%VPY%" (
    echo.
    echo [X] 环境准备失败，无法启动。
    pause
    exit /b 1
  )
)

echo ============================================
echo   场景绘卷 · 本地工作台
echo   真实地址会打印在下面，这个窗口不要关。
echo ============================================
echo.

"%VPY%" run.py 8787 --no-browser %*

echo.
echo 服务已停止。
pause
