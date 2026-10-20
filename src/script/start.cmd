@echo off
setlocal
cd /d "%~dp0"
set "SNET_WRAPPED=1"
:restart
where bun.exe >nul 2>&1
if not errorlevel 1 goto bun
where node.exe >nul 2>&1
if not errorlevel 1 goto node
echo [ERROR] Neither Bun nor Node.js found in PATH.
exit /b 1
:bun
if exist "node_modules\hono\package.json" goto bun_ready
bun.exe install --production --ignore-scripts --registry=https://registry.npmjs.org
if errorlevel 1 exit /b %errorlevel%
:bun_ready
bun.exe --smol run src/server.js %*
goto finished
:node
if exist "node_modules\hono\package.json" goto node_ready
call npm.cmd ci --omit=dev --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org
if errorlevel 1 exit /b %errorlevel%
:node_ready
node.exe --expose-gc --max-old-space-size=4096 src/server.js %*
:finished
set "result=%errorlevel%"
if "%result%"=="42" goto restart
if not "%result%"=="43" exit /b %result%
if not exist "%~dp0update.cmd" exit /b 43
call "%~dp0update.cmd"
if errorlevel 1 exit /b %errorlevel%
goto restart
