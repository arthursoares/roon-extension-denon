#!/usr/bin/env bash
# Modified for the TypeScript fork: test the demo and live startup offline.
set -euo pipefail
image="roon-extension-denon-marantz:smoke-$$"
trap 'docker image rm "$image" >/dev/null 2>&1 || :' EXIT
docker build -t "$image" .
docker run --rm --network none "$image" --demo
docker run --rm --network none --entrypoint sh "$image" -ec '
    node dist/main.js --live &
    pid=$!
    trap "kill -TERM $pid 2>/dev/null || :" EXIT
    for i in 1 2 3 4 5; do
        if node dist/main.js --status 2>/dev/null && kill -0 "$pid"; then
            kill -TERM "$pid"
            wait "$pid"
            exit 0
        fi
        sleep 1
    done
    exit 1
'
