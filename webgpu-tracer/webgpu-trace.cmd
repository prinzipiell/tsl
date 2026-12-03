@echo off
rem ---------------------------------------------------------------------------
rem  webgpu-trace for Windows
rem
rem  From a terminal in your page's project folder:
rem      C:\Frank\jobs\prinzipiell-studio\project-promo-material\_webgpu-tracer\webgpu-trace.cmd index.html [flags]
rem
rem  Or drag an .html file onto this file: it runs in that file's folder and
rem  keeps the window open at the end. Double-click it to list the flags.
rem
rem  The first run installs the dependencies (npm install) beside this file.
rem ---------------------------------------------------------------------------
setlocal EnableExtensions
chcp 65001 >nul
set "TOOL=%~dp0"

rem -- Node.js 22.15 or newer ---------------------------------------------------
where node >nul 2>nul
if errorlevel 1 goto no_node
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=15)?0:1)"
if errorlevel 1 goto old_node

rem -- the dependencies, once ---------------------------------------------------
if exist "%TOOL%node_modules\webgpu\package.json" goto installed
echo.
echo   Installing the dependencies, once ...
echo.
pushd "%TOOL%"
call npm install --no-audit --no-fund
if errorlevel 1 goto npm_failed
popd
:installed

rem -- double-clicked: list the flags --------------------------------------------
if "%~1"=="" goto help

rem -- an .html file dropped onto this file, a full path: run in its folder ------
set "FIRST=%~1"
if not "%FIRST:~1,2%"==":\" goto run
if /i not "%~x1"==".html" goto run
cd /d "%~dp1"
node "%TOOL%webgpu-trace.js" "%~nx1"
set "CODE=%errorlevel%"
echo.
pause
exit /b %CODE%

:run
node "%TOOL%webgpu-trace.js" %*
exit /b %errorlevel%

:help
node "%TOOL%webgpu-trace.js" --help
echo   Drag an .html file onto webgpu-trace.cmd, or run it from a terminal in the page's project folder.
echo.
pause
exit /b 0

:no_node
echo.
echo   Node.js wasn't found. Install Node.js 22.15 or newer from https://nodejs.org
echo.
pause
exit /b 1

:old_node
echo.
echo   This Node.js is too old: webgpu-trace needs 22.15 or newer, from https://nodejs.org
node -v
echo.
pause
exit /b 1

:npm_failed
popd
echo.
echo   npm install failed: see its output above.
echo.
pause
exit /b 1
