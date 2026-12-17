#!/usr/bin/env bash
set -euo pipefail

image=${1:?Usage: bash scripts/smoke-container.sh IMAGE}
export PUREBOARD_PASSWORD
PUREBOARD_PASSWORD=$(python3 -c 'import secrets; print(secrets.token_hex(24))')
container=$(docker run --detach --pull never \
  --publish 127.0.0.1::8080 \
  --env PUREBOARD_PASSWORD \
  --env PUREBOARD_MAX_FILE_BYTES=65536 \
  --read-only --tmpfs /tmp:size=32m,noexec,nosuid \
  --cap-drop ALL --security-opt no-new-privileges:true \
  "$image")

cleanup() {
  local status=$?
  if (( status != 0 )); then
    docker logs "$container" >&2 || true
  fi
  docker rm --force --volumes "$container" >/dev/null
}
trap cleanup EXIT

url=http://$(docker port "$container" 8080/tcp)
for attempt in {1..30}; do
  if curl --fail --silent --max-time 2 "$url/healthz" >/dev/null; then
    curl --fail --silent --show-error --max-time 5 "$url/" | grep -F 'id="app"' >/dev/null
    PUREBOARD_SMOKE_PASSWORD=$PUREBOARD_PASSWORD python3 "$(dirname "$0")/smoke.py" \
      --url "$url" --max-file-bytes 65536
    exit 0
  fi
  if [[ $(docker inspect --format '{{.State.Running}}' "$container") != true ]]; then
    echo "PureBoard exited before becoming ready." >&2
    exit 1
  fi
  sleep 1
done
echo "PureBoard did not become ready." >&2
exit 1
