@echo off
rem Conference demo. Fictional data only (data_conference). Does not open data\dosimetry.db.
cd /d "%~dp0"
start "" pythonw app.py --app --conference
