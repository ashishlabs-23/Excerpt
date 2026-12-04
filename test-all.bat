@echo off
setlocal
title Excerpt - Full Test Suite
cd /d "%~dp0"

echo [1/5] TypeScript build...
node tools\tsc.js --build
if errorlevel 1 goto :fail

echo [2/5] Syncing @excerpt/clipping-core to C:\Excerpt_Cache...
robocopy "packages\clipping-core" "C:\Excerpt_Cache\packages\clipping-core" /E /XD node_modules /NJH /NJS /NDL /NC /NS >nul
if errorlevel 8 goto :fail

echo [3/5] Running clipping-core tests...
call npm run test:core
if errorlevel 1 goto :fail

echo [4/5] Running API infrastructure and Web tests...
node tools\jest.js --config apps/api/jest.config.js apps/api/src/tests/infrastructure/PerceptionMapper.test.ts apps/api/src/tests/infrastructure/ZombieRenderFanIn.test.ts apps/api/src/tests/infrastructure/PipelineFixtureMatrix.test.ts
if errorlevel 1 goto :fail
node tools\jest.js --config apps/web/jest.config.js
if errorlevel 1 goto :fail

echo [5/5] Running QA invariant suite...
call npm run test:qa
if errorlevel 1 goto :fail

echo.
echo ALL CHECKS PASSED!
exit /b 0

:fail
echo.
echo VERIFICATION FAILED (exit %ERRORLEVEL%).
exit /b 1
