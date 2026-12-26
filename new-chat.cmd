@echo off
setlocal
chcp 65001 >nul
set "PYTHONUTF8=1"
python.exe -I -c "import sys,tomllib,tkinter" >nul 2>nul
if not errorlevel 1 (
  python.exe -I -X utf8 "%~dp0setup.py" new-chat
) else (
  py.exe -3 -I -X utf8 "%~dp0setup.py" new-chat
)
set "wb_exit=%errorlevel%"
if not "%wb_exit%"=="0" echo Please check Python 3.11+, Node.js 24 and Codex. Read README.md for help.
if not "%wb_exit%"=="0" pause
exit /b %wb_exit%
