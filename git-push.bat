@echo off
setlocal
title Excerpt - Safe Git Push
cd /d "%~dp0"

set GIT_BIN=C:\Program Files\Git\cmd\git.exe
if not exist "%GIT_BIN%" set GIT_BIN=git

echo Pushing master to origin/master (OpenSSL TLS verified)...
"%GIT_BIN%" -c http.sslBackend=openssl push origin master
if errorlevel 1 (
  echo Push failed.
  exit /b 1
)
echo Push complete!
exit /b 0
