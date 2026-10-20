@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Build.ps1" -Runtime node %*
exit /b %errorlevel%
