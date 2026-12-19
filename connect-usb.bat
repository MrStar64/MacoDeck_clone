@echo off
powershell -ExecutionPolicy Bypass -File "%~dp0connect-usb.ps1"
if errorlevel 1 pause
