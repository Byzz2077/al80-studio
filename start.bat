@echo off
rem Double-click to run AL80 Studio: serves this folder on http://localhost:8137
rem and opens it in Edge. No Python or Node needed. Close the window to stop.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\serve.ps1" %*
if errorlevel 1 pause
