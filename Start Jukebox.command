#!/bin/bash
cd "$(dirname "$0")" || exit 1
if [ ! -x .venv/bin/python ]; then
  echo "Setting up for the first time. This takes a few minutes."
  python3 -m venv .venv || { echo "Install Python from python.org, then try again."; exit 1; }
fi
.venv/bin/python -c "import streamlit, openpyxl, requests" 2>/dev/null || .venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m streamlit run app.py
