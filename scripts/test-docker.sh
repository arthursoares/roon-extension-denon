#!/usr/bin/env bash
# Modified for the TypeScript fork: test the demo and live startup offline.
set -euo pipefail
image="roon-extension-denon-marantz:smoke-$$"
container=""
cleanup() {
    if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null 2>&1 || :; fi
    docker image rm "$image" >/dev/null 2>&1 || :
}
trap cleanup EXIT
docker build -t "$image" .
docker run --rm --network none "$image" --demo

check_live() {
    container=$(docker run -d --network none "$image" "$@")
    for _ in 1 2 3 4 5; do
        if docker exec "$container" node dist/main.js --status 2>/dev/null; then
            docker stop -t 5 "$container" >/dev/null
            test "$(docker wait "$container")" = 0
            docker rm "$container" >/dev/null
            container=""
            return 0
        fi
        sleep 1
    done
    docker logs "$container" >&2
    return 1
}

check_live
check_live --live
