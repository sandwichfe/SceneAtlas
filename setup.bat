@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title 场景绘卷 · 环境准备

set "ROOT=%~dp0"
set "VENV=%ROOT%.venv"
set "VPY=%VENV%\Scripts\python.exe"

echo ============================================
echo   场景绘卷 · 环境准备
echo   目录: %ROOT%
echo ============================================
echo.

rem ---------- 1. 虚拟环境 ----------
if exist "%VPY%" (
  echo [1/2] 虚拟环境已存在，跳过创建
  goto deps
)

echo [1/2] 创建虚拟环境 .venv ...
set "HOST="
where py >nul 2>nul && (
  py -3 -c "import sys;sys.exit(0 if sys.version_info>=(3,10) else 1)" >nul 2>nul && set "HOST=py -3"
)
if not defined HOST (
  where python >nul 2>nul && set "HOST=python"
)
if not defined HOST (
  echo.
  echo [X] 没有找到可用的 Python。
  echo     请安装 Python 3.10 或更高版本，安装时勾选 "Add python.exe to PATH"。
  echo     https://www.python.org/downloads/
  echo.
  goto fail
)

%HOST% -c "import sys;sys.exit(0 if sys.version_info>=(3,10) else 1)" >nul 2>nul
if errorlevel 1 (
  echo.
  echo [X] 找到的 Python 版本过低，需要 3.10+。
  %HOST% -V
  goto fail
)

%HOST% -m venv "%VENV%"
if errorlevel 1 (
  echo [X] 创建虚拟环境失败。
  goto fail
)
if not exist "%VPY%" (
  echo [X] 虚拟环境创建后找不到 python.exe。
  goto fail
)
echo       完成: %VPY%
echo.

rem ---------- 2. 依赖 ----------
:deps
echo [2/2] 检查依赖 ...
"%VPY%" -c "import fastapi, uvicorn, httpx, multipart, PIL" >nul 2>nul
if not errorlevel 1 (
  echo       依赖已齐全
  goto done
)

echo       安装中（首次约 1-3 分钟）...
"%VPY%" -m pip install --upgrade pip --quiet --disable-pip-version-check
"%VPY%" -m pip install -r requirements.txt
if errorlevel 1 (
  echo.
  echo       默认源失败，改用清华镜像重试 ...
  "%VPY%" -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
  if errorlevel 1 goto fail
)

"%VPY%" -c "import fastapi, uvicorn, httpx, multipart, PIL" >nul 2>nul
if errorlevel 1 (
  echo [X] 依赖装完了但仍无法导入，请把上面的报错发出来。
  goto fail
)
echo       完成
echo.

:done
echo ============================================
echo   环境就绪。双击 start.bat 启动。
echo ============================================
if /i not "%~1"=="nopause" pause
exit /b 0

:fail
echo.
echo 环境准备没有完成。
if /i not "%~1"=="nopause" pause
exit /b 1
