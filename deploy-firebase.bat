@echo off
setlocal
title Excerpt - Deploy Frontend to Firebase Hosting
cd /d "%~dp0"

echo [1/4] Syncing apps\web to C:\Excerpt_Cache\web...
robocopy "apps\web" "C:\Excerpt_Cache\web" /E /XD node_modules .next out /NJH /NJS /NDL /NC /NS >nul
if errorlevel 8 goto :fail

echo [2/4] Building Next.js static export (API = https://excerpt-api.onrender.com)...
pushd "C:\Excerpt_Cache\web"
if exist .next rmdir /s /q .next
if exist out rmdir /s /q out
set NODE_ENV=production
set NEXT_PUBLIC_API_URL=https://excerpt-api.onrender.com
node "C:\Excerpt_Cache\node_modules\next\dist\bin\next" build
set BUILD_ERR=%ERRORLEVEL%
popd
if not "%BUILD_ERR%"=="0" goto :fail

echo [3/4] Copying static bundle to apps\web\out...
robocopy "C:\Excerpt_Cache\web\out" "%~dp0apps\web\out" /MIR /NJH /NJS /NDL /NC /NS >nul
if errorlevel 8 goto :fail

echo [4/4] Deploying to Firebase Hosting (excerpt-d0ab8)...
call firebase deploy --only hosting --project excerpt-d0ab8
if errorlevel 1 goto :fail

echo.
echo Deployed live to https://excerpt-d0ab8.web.app
exit /b 0

:fail
echo.
echo DEPLOY FAILED (exit %ERRORLEVEL%).
exit /b 1
