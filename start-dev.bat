@echo off
setlocal
title Excerpt - Dev Launcher
cd /d "%~dp0"

echo [1/3] Syncing @excerpt/clipping-core and apps/web to C:\Excerpt_Cache...
robocopy "packages\clipping-core" "C:\Excerpt_Cache\packages\clipping-core" /E /XD node_modules /NJH /NJS /NDL /NC /NS >nul
robocopy "apps\web" "C:\Excerpt_Cache\web" /E /XD node_modules .next out /NJH /NJS /NDL /NC /NS >nul

echo [2/3] Starting Excerpt API (port 8010)...
start "Excerpt API (8010)" cmd /k "cd /d "%~dp0" && set EXCERPT_CACHE_DIR=C:\Excerpt_Cache&& node tools\tsx.js apps\api\src\index.ts"

echo [3/3] Starting Excerpt Web (port 3000)...
start "Excerpt Web (3000)" cmd /k "cd /d "C:\Excerpt_Cache\web" && if exist .next rmdir /s /q .next && node "C:\Excerpt_Cache\node_modules\next\dist\bin\next" dev -p 3000"

timeout /t 4 /nobreak >nul
start "" "http://localhost:3000/dashboard"
echo Done. Both servers launched in separate windows.
