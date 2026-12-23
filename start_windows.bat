@echo off
cd /d "%~dp0"
if not exist .venv\ready (
  echo First run: installing, this takes a minute or two...
  py -3 -m venv .venv || python -m venv .venv || goto fail
  .venv\Scripts\python -m pip install -q -r requirements.txt || goto fail
  echo ok> .venv\ready
)
.venv\Scripts\python app.py
pause
exit /b
:fail
echo Setup failed. Install Python 3.10 or newer from python.org, tick "Add to PATH", then try again.
pause
