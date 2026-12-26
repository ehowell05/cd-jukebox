@echo off
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo Setting up for the first time. This takes a few minutes.
  py -3 -m venv .venv || python -m venv .venv
)
".venv\Scripts\python.exe" -c "import streamlit, openpyxl, requests" 2>nul || ".venv\Scripts\python.exe" -m pip install -r requirements.txt
".venv\Scripts\python.exe" -m streamlit run app.py
pause
