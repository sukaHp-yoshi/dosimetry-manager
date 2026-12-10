@echo off
rem Dev launcher: runs from source (data in .\data). Edit app.py / static\ and restart.
cd /d "%~dp0"
start "" pythonw app.py --app
