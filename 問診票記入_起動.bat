@echo off
rem Dev launcher for the questionnaire entry app (shares the same server/data as the manager app)
cd /d "%~dp0"
start "" pythonw app.py --entry --app
