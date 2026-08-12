#!/bin/sh
# Boot the dev server if nothing is listening on 8080.
#
# Uses the script's own directory as the working directory so it works
# both in a container (where /workspace was the old cwd artifact) and
# on a clean local clone.
set -eu
cd "$(dirname "$0")"
if curl -sf -o /dev/null --max-time 2 http://127.0.0.1:8080/; then
  exit 0
fi
npm run dev >>/tmp/app-startup.log 2>&1 &
