#!/bin/sh
cd "$(dirname "$0")" || exit 1
if [ ! -f .venv/ready ]; then
  echo "First run: installing, this takes a minute or two..."
  python3 -m venv .venv && .venv/bin/python -m pip install -q -r requirements.txt && touch .venv/ready || exit 1
fi
exec .venv/bin/python app.py
