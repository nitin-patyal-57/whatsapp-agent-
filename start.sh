#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
echo "================================================"
echo " WhatsApp AI Agent"
echo "================================================"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Get the LTS build from https://nodejs.org and run this again."
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "First run: installing required packages..."
  npm install --omit=dev
fi
if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created .env — enter your API key in Settings inside the Dashboard (http://127.0.0.1:3200)."
fi
exec node src/index.js
