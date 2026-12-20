@echo off
setlocal
set "NODE_EXE=C:\Users\ko198\.workbuddy-ai\binaries\node\versions\22.22.2-6\node.exe"
cd /d "%~dp0"
echo 挂机平台启动中...
echo   本机访问:   http://127.0.0.1:8088
echo   局域网访问: 见下方打印的 "局域网" 地址
echo.
"%NODE_EXE%" server.js
endlocal
