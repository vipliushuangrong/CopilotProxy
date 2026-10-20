@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Build.ps1" -Runtime auto %*
exit /b %errorlevel%
